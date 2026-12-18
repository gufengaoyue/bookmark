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
- 只有 404 / 410 / DNS 明确不存在 判为 dead（确定失效）；403 / 429 / 5xx / 超时 / 网络错误先 unknown
- urllib 没拿到 ok/dead 结论时，一律用系统 curl（完整浏览器头 + --compressed）复核一次；
  仍被 401/403/405/412/418/424/451 拒绝 → state='limited'（受限：站点在线但反爬拦截）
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
    'ok': 0, 'dead': 0, 'limited': 0, 'unknown': 0, 'skipped': 0,
    'started_at': None, 'finished_at': None,
    'cancel': False, 'canceled': False, 'error': None,
}

# 域名级故障（网络层不通）：同一域名剩余链接不必再试，直接沿用同一结论
_HOST_FATAL = ('dns_error', 'refused', 'ssl_error', 'timeout', 'reset', 'disconnected')

# 主域健康状态缓存：host -> (时间戳, 是否可达, 不可达原因)，避免重复跑检测时重复探主域
_HOST_CACHE = {}
_HOST_CACHE_TTL = 600

# 探测流程（三级，逐级升级，逐级只发 1 个请求）：
#   1) urllib  GET（带 Range，快）→ 2xx/3xx/416 直接 ok，404/410 直接 dead
#   2) curl    GET（完整浏览器头 + --compressed，系统 curl 自带 schannel TLS）
#      urllib 给出的其它一切结论（403/405/429/5xx/SSL/超时/断连…）都用 curl 复核一次：
#      - CSDN 对 urllib 返 521，curl 带浏览器头返 200
#      - 一批超时/SSL 报错的站点 curl 能正常握手并拿到 200/301/404
#   3) 仍无法判定时按原因归类：
#      - 403/405/451/418/412/5xx(WAF) 等「服务器在线但拒绝自动访问」→ state='limited'（受限）
#      - 404/410 或 DNS 明确不存在（WSAHOST_NOT_FOUND）→ dead
#      - 网络层失败（超时/DNS 临时失败/重置/SSL 失败/429 限流）→ unknown（无法确认）
# 200~399 / 416 判 ok；dead 只有 404/410/dns_not_found。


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


CURL_TIMEOUT = max(TIMEOUT + 5, 12)

_CURL_HEADERS = (
    'Accept: text/html,application/xhtml+xml,application/xml;q=0.9,'
    'image/avif,image/webp,*/*;q=0.8',
    'Accept-Language: zh-CN,zh;q=0.9,en;q=0.8',
    'Sec-Fetch-Dest: document',
    'Sec-Fetch-Mode: navigate',
    'Sec-Fetch-Site: none',
    'Sec-Fetch-User: ?1',
    'Upgrade-Insecure-Requests: 1',
)

# curl 退出码 → 失败原因（curl 拿到 code=0 即没收到 HTTP 响应时用）
_CURL_RC_REASON = {
    6: 'dns_error', 7: 'refused', 28: 'timeout',
    35: 'ssl_error', 51: 'ssl_error', 53: 'ssl_error', 54: 'ssl_error',
    58: 'ssl_error', 59: 'ssl_error', 60: 'ssl_error', 77: 'ssl_error',
    83: 'ssl_error', 90: 'ssl_error', 91: 'ssl_error',
    52: 'disconnected', 56: 'reset', 55: 'disconnected', 16: 'network_error',
}


def _classify_code(code):
    """把 HTTP 状态码归类为 (state, reason)。"""
    if 200 <= code < 400 or code == 416:
        return 'ok', ''
    if code in (404, 410):
        return 'dead', 'not_found'
    if code == 429:
        return 'unknown', 'rate_limited'
    if code in (401, 403, 405, 407, 412, 418, 424, 451):
        return 'limited', 'blocked'
    if code == 521:
        # CSDN 等站的 WAF 对非浏览器客户端返回的「反爬」状态码
        return 'limited', 'blocked'
    if code >= 500:
        return 'unknown', 'server_error'
    return 'unknown', 'http_%d' % code


def _curl_probe(url):
    """用系统 curl（完整浏览器头）复测一次。返回 (state, code, reason)。

    拿到 HTTP 响应就按状态码归类；没拿到响应（超时/DNS/SSL/断连）返回 curl 的失败原因；
    完全无法判断返回 None（调用方沿用 urllib 的结论）。
    """
    if not _CURL_EXE:
        return None
    cmd = [
        _CURL_EXE, '-s', '-o', os.devnull, '-L', '--compressed',
        '--max-redirs', str(MAX_REDIRECTS),
        '--max-time', str(int(CURL_TIMEOUT)), '-A', UA,
    ]
    for h in _CURL_HEADERS:
        cmd += ['-H', h]
    cmd += ['-w', '%{http_code}', url]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=CURL_TIMEOUT + 5,
                           errors='ignore', stdin=subprocess.DEVNULL,
                           creationflags=_NO_WINDOW_FLAGS,
                           startupinfo=_HIDE_STARTUPINFO)
    except Exception:
        return None
    raw = (p.stdout or '').strip()
    code = 0
    try:
        code = int(raw) if raw else 0
    except ValueError:
        code = 0
    if code > 0:
        state, reason = _classify_code(code)
        return state, code, reason
    why = _CURL_RC_REASON.get(p.returncode)
    if why:
        return 'unknown', 0, why
    return None


def _host_of(url):
    try:
        return (urllib.parse.urlsplit(url).hostname or '').lower()
    except Exception:
        return ''


# DNS 明确「域名不存在/无记录」的错误码：Windows 11001(WSAHOST_NOT_FOUND)、
# 11004(WSANO_DATA)；POSIX -2(EAI_NONAME)、-5(EAI_NODATA)。临时失败(11002/EAI_AGAIN)不算。
_DNS_PERMANENT_ERRNOS = {11001, 11004, -2, -5}


def _doh_nxdomain(host):
    """用阿里公共 DNS(DoH) 复核：只有公共 DNS 也明确返回 NXDOMAIN(Status=3) 才算域名不存在。

    本机 DNS 可能被劫持/过滤/临时故障（例如把仍存在的域名解析成 NXDOMAIN），
    查询失败或结果不是 3 一律保守处理，不判 dead。
    """
    try:
        url = 'https://dns.alidns.com/resolve?name=' + urllib.parse.quote(host) + '&type=A'
        req = urllib.request.Request(url, headers={'Accept': 'application/dns-json', 'User-Agent': UA})
        with urllib.request.urlopen(req, timeout=5) as r:
            data = json.loads(r.read(8192).decode('utf-8', 'ignore'))
        return data.get('Status') == 3
    except Exception:
        return False


def _dns_fail(err, hostname):
    if getattr(err, 'errno', None) in _DNS_PERMANENT_ERRNOS and hostname and _doh_nxdomain(hostname):
        return 'dead', 0, 'dns_not_found'
    return 'unknown', 0, 'dns_error'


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
            state, reason = _classify_code(code)
            return state, code, reason
    except urllib.error.HTTPError as e:
        code = int(e.code)
        try:
            e.read(1024)
        except Exception:
            pass
        state, reason = _classify_code(code)
        return state, code, reason
    except urllib.error.URLError as e:
        reason = e.reason
        if isinstance(reason, socket.gaierror):
            return _dns_fail(reason, _host_of(url))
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
    """urllib 探测；没拿到确定结论（ok/dead）时用 curl 复核一次。"""
    state, code, reason = _probe(url)
    if state in ('ok', 'dead'):
        return state, code, reason
    alt = _curl_probe(url)
    if alt is None:
        return state, code, reason
    a_state, a_code, a_reason = alt
    if a_state in ('ok', 'dead') or a_code > 0:
        return alt
    # curl 也没拿到响应：优先保留 urllib 更具体的 HTTP 状态（如 403/405/500），
    # 否则用 curl 的网络层原因（超时/SSL/断连）
    if code > 0:
        return state, code, reason
    return alt


def _host_gate(host, entries):
    """两步探测的第一步：多链接域名先探主域根路径。

    返回 None 表示主域网络层可达（继续逐条探测各链接）；
    返回 (state, reason) 表示该域名整体可直接沿用结论（网络层不通 / 域名不存在），
    该域名下所有链接不再逐条耗超时。
    只把「网络层不通」和「DNS 明确不存在」当门禁：主域返回 403/404/5xx 说明服务器在线，
    路径仍然要逐条探。
    """
    now = time.time()
    hit = _HOST_CACHE.get(host)
    if hit and now - hit[0] < _HOST_CACHE_TTL:
        return hit[1]
    scheme = (urllib.parse.urlsplit(entries[0][1]).scheme or 'https').lower()
    root = f'{scheme}://{host}/'
    state, code, reason = _probe_once(root)
    if state == 'unknown' and reason == 'timeout':
        # 主域超时可能只是一时抖动，换 curl 再给一次机会；仍超时才整域沿用结论
        alt = _curl_probe(root)
        if alt is not None and (alt[0] in ('ok', 'dead') or alt[1] > 0):
            state, code, reason = alt
    gate = None
    if state == 'unknown' and reason in _HOST_FATAL:
        gate = ('unknown', reason)
    elif state == 'dead' and reason == 'dns_not_found':
        gate = ('dead', reason)
    _HOST_CACHE[host] = (now, gate)
    return gate


def _worker(host, entries):
    """处理同一个域名的所有链接：串行 + 间隔，遇到限流/域名故障就跳过剩余。"""
    stop_reason = None      # 非空时：剩余链接统一记为 (stop_state, stop_reason)
    stop_state = 'unknown'
    consec_limited = 0      # 同一域名连续被反爬拦截的次数

    # 多链接域名：先探主域做门禁（单链接域名直接用该链接本身判断，不额外多发请求）
    if len(entries) > 1 and not _STATE['cancel']:
        t0 = time.time()
        gate = _host_gate(host, entries)
        if gate:
            g_state, g_reason = gate
            ms = int((time.time() - t0) * 1000)
            for j, (lid, url) in enumerate(entries):
                _record(lid, g_state, 0, g_reason, url, ms if j == 0 else 0)
            return

    for i, (lid, url) in enumerate(entries):
        if _STATE['cancel']:
            for j in range(i, len(entries)):
                _record(entries[j][0], 'unknown', 0, 'canceled', entries[j][1], 0)
            return
        if stop_reason:
            _record(lid, stop_state, 0, stop_reason, url, 0)
            continue
        t0 = time.time()
        state, code, reason = _probe_once(url)
        ms = int((time.time() - t0) * 1000)
        _record(lid, state, code, reason, url, ms)
        if state == 'unknown' and (reason == 'rate_limited' or reason in _HOST_FATAL):
            stop_reason, stop_state = reason, 'unknown'
        elif state == 'limited' and reason == 'blocked':
            consec_limited += 1
            if consec_limited >= 3 and i + 1 < len(entries):
                # 连续 3 条被同一站点反爬拦截：说明该站已对自动请求整体拦截，
                # 剩余链接不再继续撞（也避免把本机 IP 打进对方黑名单），统一标受限
                stop_reason, stop_state = 'blocked', 'limited'
        else:
            consec_limited = 0
        if i + 1 < len(entries) and not _STATE['cancel']:
            time.sleep(PER_HOST_GAP)


def _save_results(canceled=False):
    now = int(time.time())
    with _LOCK:
        res = dict(_RESULTS)
        summary = {
            'total': _STATE['total'], 'done': _STATE['done'],
            'ok': _STATE['ok'], 'dead': _STATE['dead'],
            'limited': _STATE.get('limited', 0),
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
            'ok': 0, 'dead': 0, 'limited': 0, 'unknown': 0, 'skipped': len(skipped),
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
    counts = {'ok': 0, 'dead': 0, 'limited': 0, 'unknown': 0, 'skipped': 0}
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