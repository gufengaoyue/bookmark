# -*- coding: utf-8 -*-
"""书签链接批量检测（后台线程）。

设计目标：高效，且尽量不触发对方限流
- 按域名分组：同一域名串行请求（间隔 0.25s），不同域名用线程池并发（默认 20 线程）
- 每条链接只发 1 次 GET（带 Range: bytes=0-1023，只读前 1KB 就断开），不做 HEAD+GET 两次
- 带真实浏览器 UA；最多跟 5 次跳转；单条超时 7s
- 两步探测：一个域名有多条链接时，先探主域根路径（如 https://www.hello-algo.com/）；
  主域网络层不通（DNS/拒绝/证书/超时/连接重置）则整个域名直接沿用该结论，
  不再逐条耗超时；主域在线（哪怕 403/404/5xx）才继续逐条探各路径。主域健康状态
  在内存里缓存 10 分钟，重复检测不重复探。
- 命中 429 立即停止该域名剩余链接（记为 unknown / rate_limited），不再继续撞
- 只有 404 / 410 判为 dead（确定失效）；403 / 429 / 5xx / 超时 / 网络错误一律 unknown
- 被 401/403/405/429/451 拦下的链接，用系统 curl 再复核一次（规避 urllib 固定
  Connection: close 被部分 WAF 判为机器人而误返 429 的问题）
- 非 http(s) 链接（javascript: / file: / chrome: 等）直接 skipped
- 检测结果不改 links.json，只写 static/api/check_result.json（派生数据，已 gitignore）
"""
import http.client
import json
import os
import shutil
import socket
import ssl
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
RESULT_FILE = os.path.join(BASE_DIR, 'static', 'api', 'check_result.json')

MAX_WORKERS = max(2, int(os.environ.get('WEB_API_CHECK_WORKERS', '20') or 20))
TIMEOUT = float(os.environ.get('WEB_API_CHECK_TIMEOUT', '7') or 7)
PER_HOST_GAP = float(os.environ.get('WEB_API_CHECK_HOST_GAP', '0.25') or 0.25)
MAX_REDIRECTS = 5

UA = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0')

_SSL_CTX = ssl.create_default_context()


class _RedirectHandler(urllib.request.HTTPRedirectHandler):
    max_redirections = MAX_REDIRECTS
    max_repeats = 2


_OPENER = urllib.request.build_opener(
    _RedirectHandler(),
    urllib.request.HTTPSHandler(context=_SSL_CTX),
)

_LOCK = threading.Lock()
_RESULTS = {}
_STATE = {
    'running': False, 'total': 0, 'done': 0,
    'ok': 0, 'dead': 0, 'unknown': 0, 'skipped': 0,
    'started_at': None, 'finished_at': None,
    'cancel': False, 'canceled': False, 'error': None,
}

# 域名级故障（网络层不通）：同一域名剩余链接不必再试，直接沿用同一结论
_HOST_FATAL = ('dns_error', 'refused', 'ssl_error', 'timeout', 'reset', 'disconnected')

# 主域健康状态缓存：host -> (时间戳, 是否可达, 不可达原因)，避免重复跑检测时重复探主域
_HOST_CACHE = {}
_HOST_CACHE_TTL = 600

# 被 401/403/405/429/451 拦下时，用系统 curl 再复核一次：
# 有些站点（如 Vercel 上的 hello-algo）会因 Python urllib 固定发送 Connection: close
# 而返回 429，curl 发出的请求则能正常 200/206，避免把可访问的链接误判为「无法确认」。
_CURL_FALLBACK_CODES = (401, 403, 405, 429, 451)


def _find_curl():
    if os.environ.get('WEB_API_CHECK_CURL', '1') == '0':
        return None
    if os.name == 'nt':
        p = os.path.join(os.environ.get('SystemRoot', r'C:\Windows'), 'System32', 'curl.exe')
        if os.path.isfile(p):
            return p
    return shutil.which('curl')


_CURL_EXE = _find_curl()

# 服务用 pythonw 启动时没有控制台，子进程若不带 CREATE_NO_WINDOW 会各自弹出一个
# 空白控制台窗口（批量检测时很多链接走 curl 复核，就会在桌面上层叠出一堆窗口）。
_NO_WINDOW_FLAGS = getattr(subprocess, 'CREATE_NO_WINDOW', 0) if os.name == 'nt' else 0
try:
    _HIDE_STARTUPINFO = subprocess.STARTUPINFO()
    _HIDE_STARTUPINFO.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    _HIDE_STARTUPINFO.wShowWindow = subprocess.SW_HIDE
except Exception:
    _HIDE_STARTUPINFO = None


def _curl_probe(url):
    """用系统 curl 复测一次。成功返回 (state, code, reason)，否则 None。"""
    if not _CURL_EXE:
        return None
    cmd = [
        _CURL_EXE, '-s', '-o', os.devnull, '-L', '--max-redirs', str(MAX_REDIRECTS),
        '--max-time', str(int(TIMEOUT)), '-A', UA,
        '-H', 'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        '-H', 'Accept-Language: zh-CN,zh;q=0.9,en;q=0.8',
        '-H', 'Range: bytes=0-1023',
        '-w', '%{http_code}', url,
    ]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=TIMEOUT + 4,
                           errors='ignore', stdin=subprocess.DEVNULL,
                           creationflags=_NO_WINDOW_FLAGS,
                           startupinfo=_HIDE_STARTUPINFO)
    except Exception:
        return None
    try:
        code = int((p.stdout or '').strip())
    except ValueError:
        return None
    if code == 0:
        return None
    if 200 <= code < 400 or code == 416:
        return 'ok', code, ''
    if code in (404, 410):
        return 'dead', code, 'not_found'
    if code == 429:
        return 'unknown', code, 'rate_limited'
    if code in (401, 403, 407, 451):
        return 'unknown', code, 'blocked'
    if code >= 500:
        return 'unknown', code, 'server_error'
    return None


def _host_of(url):
    try:
        return (urllib.parse.urlsplit(url).hostname or '').lower()
    except Exception:
        return ''


def _probe(url):
    """探测一个 http(s) 链接。返回 (state, code, reason)。"""
    req = urllib.request.Request(url, method='GET', headers={
        'User-Agent': UA,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        'Range': 'bytes=0-1023',
        'Connection': 'close',
    })
    try:
        with _OPENER.open(req, timeout=TIMEOUT) as resp:
            status = getattr(resp, 'status', None) or resp.getcode()
            try:
                resp.read(1024)
            except Exception:
                pass
            code = int(status)
            if 200 <= code < 400 or code == 416:
                return 'ok', code, ''
            return 'unknown', code, 'http_%d' % code
    except urllib.error.HTTPError as e:
        code = int(e.code)
        try:
            e.read(1024)
        except Exception:
            pass
        if code in (404, 410):
            return 'dead', code, 'not_found'
        if code == 429:
            return 'unknown', code, 'rate_limited'
        if code in (401, 403, 407, 451):
            return 'unknown', code, 'blocked'
        if code >= 500:
            return 'unknown', code, 'server_error'
        return 'unknown', code, 'http_%d' % code
    except urllib.error.URLError as e:
        reason = e.reason
        if isinstance(reason, socket.gaierror):
            return 'unknown', 0, 'dns_error'
        if isinstance(reason, ssl.SSLError):
            return 'unknown', 0, 'ssl_error'
        if isinstance(reason, (socket.timeout, TimeoutError)):
            return 'unknown', 0, 'timeout'
        if isinstance(reason, ConnectionRefusedError):
            return 'unknown', 0, 'refused'
        if isinstance(reason, http.client.RemoteDisconnected):
            return 'unknown', 0, 'disconnected'
        if isinstance(reason, (ConnectionResetError, ConnectionAbortedError)):
            return 'unknown', 0, 'reset'
        return 'unknown', 0, str(reason)[:120] or 'network_error'
    except (socket.timeout, TimeoutError):
        return 'unknown', 0, 'timeout'
    except ssl.SSLError:
        return 'unknown', 0, 'ssl_error'
    except ConnectionRefusedError:
        return 'unknown', 0, 'refused'
    except http.client.RemoteDisconnected:
        return 'unknown', 0, 'disconnected'
    except (ConnectionResetError, ConnectionAbortedError, BrokenPipeError):
        return 'unknown', 0, 'reset'
    except Exception as e:
        return 'unknown', 0, (type(e).__name__ + ': ' + str(e))[:120]


def _record(lid, state, code, reason, url, ms):
    res = {'state': state, 'code': code, 'reason': reason, 'ms': ms,
           'at': int(time.time()), 'url': url}
    with _LOCK:
        _RESULTS[lid] = res
        _STATE['done'] += 1
        _STATE[state] = _STATE.get(state, 0) + 1


def _probe_once(url):
    """urllib 探测；被 401/403/405/429/451 拦下时用 curl 复核一次。"""
    state, code, reason = _probe(url)
    if state == 'unknown' and code in _CURL_FALLBACK_CODES:
        alt = _curl_probe(url)
        if alt is not None:
            state, code, reason = alt
    return state, code, reason


def _host_gate(host, entries):
    """两步探测的第一步：多链接域名先探主域根路径。

    返回 None 表示主域网络层可达（继续逐条探测各链接）；
    返回原因字符串表示主域网络层不通（timeout / dns_error / refused / ssl_error /
    reset / disconnected），该域名下所有链接直接沿用同一结论，不再逐条耗超时。
    只把「网络层不通」当门禁：主域返回 403/404/5xx 说明服务器在线，路径仍然要逐条探。
    """
    now = time.time()
    hit = _HOST_CACHE.get(host)
    if hit and now - hit[0] < _HOST_CACHE_TTL:
        return None if hit[1] else hit[2]
    scheme = (urllib.parse.urlsplit(entries[0][1]).scheme or 'https').lower()
    root = f'{scheme}://{host}/'
    state, code, reason = _probe_once(root)
    if state == 'unknown' and reason in _HOST_FATAL:
        _HOST_CACHE[host] = (now, False, reason)
        return reason
    _HOST_CACHE[host] = (now, True, '')
    return None


def _worker(host, entries):
    """处理同一个域名的所有链接：串行 + 间隔，遇到限流/域名故障就跳过剩余。"""
    stop_reason = None

    # 多链接域名：先探主域做门禁（单链接域名直接用该链接本身判断，不额外多发请求）
    if len(entries) > 1 and not _STATE['cancel']:
        t0 = time.time()
        gate = _host_gate(host, entries)
        if gate:
            ms = int((time.time() - t0) * 1000)
            for j, (lid, url) in enumerate(entries):
                _record(lid, 'unknown', 0, gate, url, ms if j == 0 else 0)
            return

    for i, (lid, url) in enumerate(entries):
        if _STATE['cancel']:
            for j in range(i, len(entries)):
                _record(entries[j][0], 'unknown', 0, 'canceled', entries[j][1], 0)
            return
        if stop_reason:
            _record(lid, 'unknown', 0, stop_reason, url, 0)
            continue
        t0 = time.time()
        state, code, reason = _probe_once(url)
        ms = int((time.time() - t0) * 1000)
        _record(lid, state, code, reason, url, ms)
        if state == 'unknown' and (reason == 'rate_limited' or reason in _HOST_FATAL):
            stop_reason = reason
        if i + 1 < len(entries) and not _STATE['cancel']:
            time.sleep(PER_HOST_GAP)


def _save_results(canceled=False):
    now = int(time.time())
    with _LOCK:
        res = dict(_RESULTS)
        summary = {
            'total': _STATE['total'], 'done': _STATE['done'],
            'ok': _STATE['ok'], 'dead': _STATE['dead'],
            'unknown': _STATE['unknown'], 'skipped': _STATE['skipped'],
            'canceled': bool(canceled),
        }
    payload = {'checked_at': now, 'summary': summary, 'results': res}
    tmp = RESULT_FILE + '.tmp'
    os.makedirs(os.path.dirname(RESULT_FILE), exist_ok=True)
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(payload, f, ensure_ascii=False)
    os.replace(tmp, RESULT_FILE)


def _run(groups):
    try:
        if groups:
            workers = min(MAX_WORKERS, max(1, len(groups)))
            with ThreadPoolExecutor(max_workers=workers) as pool:
                futures = [pool.submit(_worker, host, entries)
                           for host, entries in groups.items()]
                for f in futures:
                    try:
                        f.result()
                    except Exception:
                        pass
        _save_results(canceled=bool(_STATE['cancel']))
    except Exception as e:
        _STATE['error'] = str(e)
    finally:
        with _LOCK:
            _STATE['running'] = False
            _STATE['finished_at'] = time.time()
            _STATE['canceled'] = bool(_STATE['cancel'])


def start(items):
    """启动后台批量检测。已在运行则抛 RuntimeError。"""
    with _LOCK:
        if _STATE['running']:
            raise RuntimeError('检测任务正在进行中，请等它结束')

    groups = {}
    skipped = []
    total = 0
    for item in items or []:
        if not isinstance(item, dict):
            continue
        lid = str(item.get('id', '')).strip()
        url = (item.get('url') or '').strip()
        if not lid:
            continue
        total += 1
        try:
            scheme = urllib.parse.urlsplit(url).scheme.lower()
        except Exception:
            scheme = ''
        host = _host_of(url)
        if scheme not in ('http', 'https') or not host:
            skipped.append((lid, url))
            continue
        groups.setdefault(host, []).append((lid, url))

    now = time.time()
    with _LOCK:
        _RESULTS.clear()
        _STATE.update({
            'running': True, 'total': total, 'done': len(skipped),
            'ok': 0, 'dead': 0, 'unknown': 0, 'skipped': len(skipped),
            'started_at': now, 'finished_at': None,
            'cancel': False, 'canceled': False, 'error': None,
        })
        for lid, url in skipped:
            _RESULTS[lid] = {'state': 'skipped', 'code': 0, 'reason': 'non_http',
                             'ms': 0, 'at': int(now), 'url': url}

    threading.Thread(target=_run, args=(groups,), daemon=True).start()
    return {'total': total, 'hosts': len(groups), 'skipped': len(skipped)}


def stop():
    _STATE['cancel'] = True


def progress():
    with _LOCK:
        p = dict(_STATE)
    now = time.time()
    started = p.get('started_at') or now
    elapsed = max(0.0, (p.get('finished_at') or now) - started)
    p['elapsed'] = round(elapsed, 1)
    done = p.get('done') or 0
    total = p.get('total') or 0
    if p.get('running') and done > 0 and total > done and elapsed > 0:
        p['eta'] = int(elapsed / done * (total - done))
    else:
        p['eta'] = 0
    p['max_workers'] = MAX_WORKERS
    p['host_gap'] = PER_HOST_GAP
    return p


def load_results():
    try:
        with open(RESULT_FILE, encoding='utf-8') as f:
            data = json.load(f)
        if isinstance(data, dict) and isinstance(data.get('results'), dict):
            return data
    except Exception:
        pass
    return {'checked_at': 0, 'summary': {}, 'results': {}}


def clear_results():
    with _LOCK:
        if _STATE['running']:
            raise RuntimeError('检测任务正在进行中，停止后才能清除')
    try:
        if os.path.exists(RESULT_FILE):
            os.remove(RESULT_FILE)
    except OSError:
        pass


def drop(ids):
    """批量删除后，把已删掉的 id 从结果文件里摘掉。"""
    id_set = {str(x) for x in ids or []}
    if not id_set:
        return
    data = load_results()
    res = data.get('results') or {}
    changed = False
    for k in list(res.keys()):
        if k in id_set:
            res.pop(k, None)
            changed = True
    if not changed:
        return
    # 同步重算 summary，避免删除后顶部统计条还停在旧数字
    counts = {'ok': 0, 'dead': 0, 'unknown': 0, 'skipped': 0}
    for v in res.values():
        st = v.get('state') if isinstance(v, dict) else None
        if st in counts:
            counts[st] += 1
    summary = dict(data.get('summary') or {})
    summary.update(counts)
    summary['done'] = len(res)
    summary['total'] = len(res)
    data['summary'] = summary
    try:
        tmp = RESULT_FILE + '.tmp'
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(data, f, ensure_ascii=False)
        os.replace(tmp, RESULT_FILE)
    except OSError:
        pass