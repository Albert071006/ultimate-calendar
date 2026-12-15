"""Private stdio reader. No GUI, network, send actions, or saved database keys."""
from __future__ import annotations
import argparse
import base64
import contextlib
import ctypes
from datetime import datetime, timedelta, timezone
import hashlib
import importlib.util
import io
import json
import logging
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import types
import xml.etree.ElementTree as ET

MAX_LINE = 16384
MAX_TEXT = 990000

_media_spec = importlib.util.spec_from_file_location('calendar_wechat_local_media', Path(__file__).parent / 'local_media.py')
local_media = importlib.util.module_from_spec(_media_spec)
_media_spec.loader.exec_module(local_media)

class ReaderError(Exception):
    def __init__(self, code, message, *, candidates=None):
        super().__init__(message)
        self.code = code
        self.details = {'candidates': candidates} if candidates else {}


def candidate_token(account_dir_name):
    data = ('wechat-account-candidate:' + account_dir_name).encode()
    return 'wc:' + hashlib.sha256(data).hexdigest()[:16]


def masked_account(value):
    if not re.fullmatch(r'[A-Za-z0-9_.-]+', value):
        return '***'
    if value.startswith('wxid_'):
        return 'wxid_***' + (value[-4:] if len(value) > 9 else '')
    return value[:2] + '***' + value[-4:] if len(value) > 6 else '***'


def last_active_at(timestamp):
    if type(timestamp) not in (int, float) or timestamp <= 0:
        return None
    try:
        return datetime.fromtimestamp(timestamp, timezone(timedelta(hours=8))).isoformat(timespec='seconds')
    except (ValueError, OverflowError, OSError):
        return None


def build_candidates(accounts):
    # list_accounts already orders directories by descending database mtime.
    recent = accounts[:20]
    labels = [masked_account(a['wxid']) for a in recent]
    return [
        {'id': candidate_token(a['account']),
         'maskedAccount': label if labels.count(label) == 1 else f'{label}（{index}）',
         'lastActiveAt': last_active_at(a.get('last_activity'))}
        for index, (a, label) in enumerate(zip(recent, labels), 1)
    ]

def encode_cursor(key):
    return base64.urlsafe_b64encode(json.dumps(list(key), separators=(',', ':')).encode()).decode()

def parse_cursor(value):
    if value is None:
        return None
    try:
        if not isinstance(value, str) or len(value) > 1000:
            raise ValueError()
        key = json.loads(base64.b64decode(value, altchars=b'-_', validate=True))
        if not isinstance(key, list) or len(key) != 3 or type(key[0]) is not int or type(key[2]) is not int or not isinstance(key[1], str) or len(key[1]) > 200:
            raise ValueError()
        return tuple(key)
    except (ValueError, TypeError, UnicodeError):
        raise ReaderError('VALIDATION', '微信历史游标无效') from None

def strict_rows(tables, cursor, limit, shard_label, direction='older', since=None):
    """Bounded keyset pagination; never swallow a missing/unreadable shard."""
    if direction not in ('older', 'newer') or (direction == 'newer' and cursor is None):
        raise ReaderError('VALIDATION', '微信历史分页方向无效')
    if since is not None and (type(since) is not int or not 0 <= since <= 253370000000):
        raise ReaderError('VALIDATION', '微信历史时间窗口无效')
    compare, order = ('<', 'DESC') if direction == 'older' else ('>', 'ASC')
    rows = []
    for conn, table in tables:
        if not re.fullmatch(r'[A-Za-z0-9_]+', table):
            raise ReaderError('STORAGE', '微信消息表格式不支持')
        shard = shard_label(conn)
        conditions, params = [], []
        if cursor:
            seq, before_shard, local_id = cursor
            conditions.append(f'(sort_seq {compare} ? OR (sort_seq = ? AND (? {compare} ? OR (? = ? AND local_id {compare} ?))))')
            params = [seq, seq, shard, before_shard, shard, before_shard, local_id]
        if since is not None:
            conditions.append('create_time >= ?')
            params.append(since)
        where = 'WHERE ' + ' AND '.join(conditions) if conditions else ''
        rows.extend(conn.execute(
            'SELECT local_id,local_type,real_sender_id,create_time,message_content,source,packed_info_data,compress_content,server_id,sort_seq,? AS shard '
            f'FROM "{table}" {where} ORDER BY sort_seq {order},local_id {order} LIMIT ?',
            [shard, *params, limit + 1]).fetchall())
    rows.sort(key=lambda row: (row['sort_seq'], row['shard'], row['local_id']), reverse=direction == 'older')
    return rows[:limit], len(rows) > limit

def xml_root(value):
    return local_media.parse_xml(value)

def message_identity(row):
    server_id = row['server_id']
    return 's:' + str(server_id) if server_id and str(server_id) != '0' else 'l:' + hashlib.sha256(json.dumps([row['shard'], row['local_id'], row['create_time']], separators=(',', ':')).encode()).hexdigest()


def media_locator(row):
    return 'wm1:' + base64.urlsafe_b64encode(json.dumps([row['shard'], row['local_id']], separators=(',', ':')).encode()).decode()


def parse_media_locator(value):
    try:
        if not isinstance(value, str) or not value.startswith('wm1:') or len(value) > 500:
            raise ValueError()
        decoded = json.loads(base64.b64decode(value[4:], altchars=b'-_', validate=True))
        if not isinstance(decoded, list) or len(decoded) != 2 or not isinstance(decoded[0], str) or not re.fullmatch(r'message__message_\d{1,10}\.db', decoded[0]) or type(decoded[1]) is not int or not 0 < decoded[1] <= 9223372036854775807:
            raise ValueError()
        return tuple(decoded)
    except (ValueError, TypeError, UnicodeError):
        raise ReaderError('VALIDATION', '微信附件来源标识无效') from None


def mention_segments(source, self_wxid):
    if not source:
        return []
    if isinstance(source, bytes):
        source = source.decode('utf-8', errors='replace')
    root = local_media.parse_xml(source, extract_message=False)
    unknown = root is None
    self_mentioned = all_mentioned = False
    count, segments = 0, []
    # The source column describes the outer message. Ignore mentions belonging
    # to nested quotes or forwards, even when their lists are much longer.
    lists = [] if root is None else root.findall('atuserlist') + root.findall('msgsource/atuserlist')
    for node in lists:
        if len(node):
            unknown = True
        for item in re.finditer(r'[^,]+', node.text or ''):
            wxid = item.group().strip()
            if not wxid:
                continue
            count += 1
            if wxid == 'notify@all':
                all_mentioned = True
                target = 'all'
            elif re.fullmatch(r'[A-Za-z0-9_.-]{1,180}', wxid):
                self_mentioned |= wxid == self_wxid
                target = 'wechat:' + wxid
            else:
                unknown = True
                continue
            if count <= 100:
                segments.append({'type': 'at', 'data': {'wechat': target}})
    if not count and not unknown:
        return []
    if all_mentioned:
        audience = 'all'
    elif self_mentioned:
        audience = 'self'
    elif unknown or not self_wxid:
        audience = 'unknown'
    else:
        audience = 'others'
    # Bound the wire payload, never the membership decision. Only the result
    # relative to this bound account is needed for a long, folded mention list.
    if count > 100:
        segments = []
    segments.append({'type': 'wechat_mentions', 'data': {'audience': audience, 'truncated': count > 100}})
    return segments


def normalize_row(db, row, maps, group_id, names):
    message = db._msg_row_to_dict(row, maps)
    sender = message.get('sender_username') or ''
    raw_type = int(row['local_type']) & 0xFFFFFFFF
    content = message.get('content') or ''
    if not isinstance(content, str):
        content = '[暂不支持的消息]'
    attachment = local_media.attachment_description(row['local_type'], content)
    # Never send original media XML (which can include decryption keys) to the calendar.
    if raw_type != 1:
        root = xml_root(content)
        if root is not None:
            titles = [root.findtext('.//appmsg/title'), root.findtext('.//appmsg/des')]
            content = '\n'.join(v for v in titles if v) or ''
        elif content.lstrip().startswith('<'):
            content = ''
        if not attachment and (raw_type in (3, 34, 43, 49) or not content):
            content = '\n'.join(filter(None, [content, f'[{message.get("type", "附件")}：当前只读采集未读取附件内容，请在微信查看]']))
    segments = [{'type': 'text', 'data': {'text': content[:MAX_TEXT]}}] if content else []
    if attachment:
        segments.append({'type': attachment['kind'], 'data': {'file': media_locator(row), 'name': attachment['name'], 'size': attachment['size']}})
    segments.extend(mention_segments(row['source'], db.wxid))
    return {'message_type': 'group', 'group_id': group_id, 'message_id': message_identity(row),
            'time': row['create_time'], 'user_id': 'wechat:' + sender if sender else '',
            'sender': {'nickname': names.get(sender, '')}, 'message': segments}

def load_vendor():
    # Deliberately skip upstream __init__, UIA, sending, media, and logger side effects.
    logger = types.ModuleType('wechatauto.logger')
    logger.wxlog = logging.getLogger('calendar-wechat')
    logger.wxlog.handlers = [logging.NullHandler()]
    logger.wxlog.propagate = False
    sys.modules['wechatauto.logger'] = logger
    spec = importlib.util.spec_from_file_location('calendar_wechat_db', Path(__file__).parent / 'vendor/db.py')
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module

def protect_directory(path):
    """Fail closed if the private cache cannot be limited to this Windows user."""
    path.mkdir(parents=True, exist_ok=True)
    if os.name != 'nt':
        raise ReaderError('UNSUPPORTED', '微信本机采集仅支持 Windows')
    result = subprocess.run(['whoami', '/user', '/fo', 'csv', '/nh'], capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
    match = re.search(rb'S-1-5-[0-9-]+', result.stdout)
    if not match:
        raise ReaderError('PERMISSION', '无法保护微信本机缓存目录')
    sid = match.group().decode('ascii')
    result = subprocess.run(['icacls', str(path), '/inheritance:r', '/grant:r', f'*{sid}:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'], capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        raise ReaderError('PERMISSION', '无法保护微信本机缓存目录')

class Reader:
    def __init__(self, workdir):
        self.module = load_vendor()
        protect_directory(Path(workdir))
        self.temp = tempfile.TemporaryDirectory(prefix='reader-', dir=workdir)
        self.db = None
        self.groups = {}
        self.names = {}
        self.validated_at = 0
        self.pids = ()
        self.media = None

    def close(self):
        self.db = None
        self.media = None
        self.temp.cleanup()

    def connect(self, account_id=None, account_candidate_id=None):
        if account_id is not None and (not isinstance(account_id, str) or not account_id.startswith('wechat:')):
            raise ReaderError('VALIDATION', '微信账号标识无效')
        if account_candidate_id is not None:
            if account_id is not None:
                raise ReaderError('VALIDATION', '已绑定微信账号时不能通过候选标识切换')
            if not isinstance(account_candidate_id, str) or not re.fullmatch(r'wc:[a-f0-9]{16}', account_candidate_id):
                raise ReaderError('VALIDATION', '微信账号候选标识无效')
        all_accounts = self.module.list_accounts()
        if account_id:
            accounts = [a for a in all_accounts if 'wechat:' + a['wxid'] == account_id]
            if not accounts:
                raise ReaderError('ACCOUNT_NOT_FOUND', '未找到已绑定的微信账号资料目录')
            if len(accounts) > 1:
                raise ReaderError('MULTIPLE_ACCOUNTS', '检测到已绑定微信账号存在多个本地资料目录')
        else:
            if not all_accounts:
                raise ReaderError('ACCOUNT_NOT_FOUND', '未找到微信账号资料目录')
            if account_candidate_id:
                accounts = [a for a in all_accounts if candidate_token(a['account']) == account_candidate_id]
                if len(accounts) != 1:
                    raise ReaderError('MULTIPLE_ACCOUNTS', '所选微信账号目录已变化，请重新选择',
                                      candidates=build_candidates(all_accounts))
            elif len(all_accounts) > 1:
                raise ReaderError('MULTIPLE_ACCOUNTS', '检测到多个微信账号资料目录',
                                  candidates=build_candidates(all_accounts))
            else:
                accounts = all_accounts
        module = self.module
        class BoundDB(module.WeChatDB):
            # Keys stay in this process. Never read/write upstream global key caches.
            def _load_key_cache(self, path): return {}
            def _save_keys(self): pass
            def _stable_key_file(self, account=None): return None
            def _try_other_accounts(self): return False
            def _select_account_by_keys(self, candidates): return False
            def extract_master_key(self): return None
            def _open(self, rel):
                conn = super()._open(rel)
                stamp = Path(self.workdir) / (rel.replace(os.sep, '__') + '.stamp')
                try:
                    fields = stamp.read_text().split(',')
                    if len(fields) != 6 or int(fields[-1]) < 0:
                        stamp.unlink(missing_ok=True)
                        raise ReaderError('READ_PENDING', '微信正在保存新消息，稍后自动重试')
                except Exception:
                    conn.close()
                    raise
                return conn
            def _load_or_extract_keys(self, master_key=None):
                self._keys = self.extract_keys()
                if not self._keys or not any('contact' in rel and self._key_works(rel) for rel in self._keys):
                    raise ReaderError('NOT_LOGGED_IN', '无法读取该微信账号，请确认已登录且微信版本受支持')
        try:
            db = BoundDB(account=accounts[0]['account'], workdir=self.temp.name)
            pids = tuple(sorted(db._find_weixin_pids()))
            if not pids:
                raise ReaderError('NOT_LOGGED_IN', '请先登录电脑微信')
            self.db = db
            self.media = local_media.LocalMedia(self.db, self.module, Path(self.temp.name) / 'media')
            self.pids = pids
            self.validated_at = time.monotonic()
            self.refresh_groups()
        except ReaderError as error:
            if account_id is None and account_candidate_id and len(all_accounts) > 1 and error.code == 'NOT_LOGGED_IN':
                raise ReaderError('NOT_LOGGED_IN', str(error), candidates=build_candidates(all_accounts)) from None
            raise

    def verify(self, account_id=None, account_candidate_id=None):
        if account_candidate_id is not None:
            if account_id is not None:
                raise ReaderError('VALIDATION', '已绑定微信账号时不能通过候选标识切换')
            if not isinstance(account_candidate_id, str) or not re.fullmatch(r'wc:[a-f0-9]{16}', account_candidate_id):
                raise ReaderError('VALIDATION', '微信账号候选标识无效')
        if self.db is None:
            self.connect(account_id, account_candidate_id)
        actual = 'wechat:' + self.db.wxid
        if account_id is not None and actual != account_id:
            raise ReaderError('ACCOUNT_CHANGED', '微信账号已改变，请重新确认账号和群选择')
        if account_candidate_id is not None and candidate_token(self.db.account) != account_candidate_id:
            raise ReaderError('ACCOUNT_CHANGED', '微信账号已改变，请重新确认账号和群选择')
        current_pids = tuple(sorted(self.db._find_weixin_pids()))
        if not current_pids or current_pids != self.pids:
            raise ReaderError('NOT_LOGGED_IN', '微信已退出或重新启动，请重新连接')
        if time.monotonic() - self.validated_at > 60:
            # Revalidate keys from live process, so a logged-out cached DB is not called online.
            keys = self.db.extract_keys()
            contacts = [rel for rel in keys if 'contact' in rel]
            if not contacts:
                raise ReaderError('IDENTITY_UNAVAILABLE', '暂时无法确认当前微信账号，稍后重新连接')
            self.db._keys = keys
            self.validated_at = time.monotonic()
        return actual

    def refresh_groups(self):
        conn = self.db._contact_conn()
        if conn is None:
            raise ReaderError('STORAGE', '无法读取微信群列表')
        try:
            self.names = {r['username']: (r['remark'] or r['nick_name'] or '') for r in conn.execute('SELECT username,remark,nick_name FROM contact')}
            self.groups = {r['username']: self.names.get(r['username'], '') or r['username'] for r in conn.execute('SELECT username FROM chat_room') if r['username'].endswith('@chatroom')}
        finally:
            conn.close()

    def handle(self, request):
        if not isinstance(request, dict) or set(request) - {'id', 'action', 'accountId', 'accountCandidateId', 'groupId', 'cursor', 'direction', 'since', 'limit', 'messageId', 'locatorId', 'kind'}:
            raise ReaderError('VALIDATION', '微信采集请求格式无效')
        action = request.get('action')
        if action not in ('status', 'groups', 'history', 'media'):
            raise ReaderError('VALIDATION', '微信采集只允许查询状态、群列表、群历史和原消息附件')
        candidate_id = request.get('accountCandidateId')
        if candidate_id is not None:
            if action != 'status' or request.get('accountId') is not None:
                raise ReaderError('VALIDATION', '仅可在未绑定账号连接状态核验时指定微信账号候选')
            if not isinstance(candidate_id, str) or not re.fullmatch(r'wc:[a-f0-9]{16}', candidate_id):
                raise ReaderError('VALIDATION', '微信账号候选标识无效')
        account_id = self.verify(request.get('accountId'), candidate_id)
        if action == 'status':
            return {'accountId': account_id, 'nickname': self.names.get(self.db.wxid, '') or '微信账号'}
        if action == 'groups':
            self.refresh_groups()
            return [{'id': key, 'name': value} for key, value in self.groups.items()]
        if request.get('accountId') != account_id:
            raise ReaderError('VALIDATION', '读取群消息前需要绑定微信账号')
        group = request.get('groupId')
        if not isinstance(group, str) or group not in self.groups:
            raise ReaderError('VALIDATION', '该群不属于已连接的微信账号')
        if action == 'media':
            kind = request.get('kind')
            message_id = request.get('messageId')
            if kind not in ('image', 'file') or not isinstance(message_id, str) or not re.fullmatch(r'(?:s:-?\d{1,20}|l:[a-f0-9]{64})', message_id):
                raise ReaderError('VALIDATION', '微信附件请求格式无效')
            shard, local_id = parse_media_locator(request.get('locatorId'))
            def read_media(tables):
                rows = []
                for conn, table in tables:
                    if self.db._shard_label(conn) != shard:
                        continue
                    if not re.fullmatch(r'[A-Za-z0-9_]+', table):
                        raise ReaderError('STORAGE', '微信消息表格式不支持')
                    rows.extend(conn.execute('SELECT local_id,local_type,real_sender_id,create_time,message_content,source,packed_info_data,compress_content,server_id,sort_seq,? AS shard FROM "' + table + '" WHERE local_id=? LIMIT 2', (shard, local_id)).fetchall())
                if len(rows) != 1 or message_identity(rows[0]) != message_id:
                    raise ReaderError('NOT_FOUND', '原微信消息已变化或无法定位，请重新读取该群记录')
                row = dict(rows[0])
                content = self.db._msg_row_to_dict(row, {})['content']
                attachment = local_media.attachment_description(row['local_type'], content)
                if not attachment or attachment['kind'] != kind:
                    raise ReaderError('VALIDATION', '附件类型与原微信消息不一致')
                return self.media.materialize(row, content, group, kind)
            result = self.db._run_msg_query(group, read_media)
            if result is None:
                raise ReaderError('NOT_FOUND', '原微信消息暂不可读取，请重新读取该群记录')
            return result
        limit = request.get('limit', 100)
        if type(limit) is not int or not 1 <= limit <= 100:
            raise ReaderError('VALIDATION', '微信消息分页大小无效')
        cursor = parse_cursor(request.get('cursor'))
        direction = request.get('direction', 'older')
        def query(tables):
            rows, more = strict_rows(tables, cursor, limit, self.db._shard_label, direction, request.get('since'))
            maps = self.db._shard_maps(tables)
            messages = [normalize_row(self.db, row, maps, group, self.names) for row in rows]
            def position(row):
                return encode_cursor((row['sort_seq'], row['shard'], row['local_id']))
            # Local exhaustion ends this sweep only; another device may sync older rows later.
            return {'messages': messages, 'nextCursor': position(rows[-1]) if more else None,
                    'latestCursor': position(rows[0 if direction == 'older' else -1]) if rows else None,
                    'complete': False}
        return self.db._run_msg_query(group, query) or {'messages': [], 'nextCursor': None, 'complete': False}

def main():
    sys.stdout.reconfigure(encoding='utf-8', errors='strict')
    parser = argparse.ArgumentParser()
    parser.add_argument('--workdir', required=True)
    parser.add_argument('--cache-root')
    args = parser.parse_args()
    reader = None
    try:
        while True:
            line = sys.stdin.buffer.readline(MAX_LINE + 1)
            if not line:
                break
            if len(line) > MAX_LINE:
                break
            request_id = None
            try:
                request = json.loads(line)
                request_id = request.get('id') if isinstance(request, dict) else None
                if not isinstance(request_id, (str, int)) or isinstance(request_id, bool):
                    raise ReaderError('VALIDATION', '缺少请求标识')
                with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                    # The parent persists both PIDs and the directory identity before
                    # sending the first RPC. EOF during startup creates no plaintext.
                    if reader is None:
                        workdir = Path(args.workdir).resolve(strict=bool(args.cache_root))
                        if args.cache_root:
                            root = Path(args.cache_root).resolve(strict=True)
                            if workdir.parent != root or not re.fullmatch(r'session-[0-9a-f-]{36}', workdir.name):
                                raise ReaderError('PERMISSION', '微信临时会话目录无效')
                            protect_directory(root)
                        reader = Reader(workdir)
                    data = reader.handle(request)
                response = {'id': request_id, 'ok': True, 'data': data}
            except ReaderError as error:
                response = {'id': request_id, 'ok': False, 'error': {'code': error.code, 'message': str(error), **error.details}}
            except local_media.MediaError as error:
                response = {'id': request_id, 'ok': False, 'error': {'code': error.code, 'message': str(error)}}
            except Exception:
                response = {'id': request_id, 'ok': False, 'error': {'code': 'READ_FAILED', 'message': '微信本机读取失败，请检查登录状态或客户端兼容性'}}
            sys.stdout.write(json.dumps(response, ensure_ascii=False, separators=(',', ':')) + '\n')
            sys.stdout.flush()
    finally:
        if reader:
            reader.close()

if __name__ == '__main__':
    main()
