"""Offline tests: synthetic SQLite shards only; never loads the WeChat vendor reader."""
import base64
import importlib.util
import io
import json
import os
from pathlib import Path
import sqlite3
import tempfile
import types
import unittest
from unittest.mock import Mock, patch


spec = importlib.util.spec_from_file_location(
    'wechat_worker_under_test', Path(__file__).resolve().parents[1] / 'scripts/wechat/worker.py')
worker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(worker)


class Shards:
    def __init__(self):
        self.connections = []
        self.labels = {}

    def add(self, label, rows):
        conn = sqlite3.connect(':memory:')
        conn.row_factory = sqlite3.Row
        conn.execute('CREATE TABLE Msg_fixture (local_id INTEGER PRIMARY KEY, local_type INTEGER, real_sender_id INTEGER, create_time INTEGER, message_content TEXT, source TEXT, packed_info_data BLOB, compress_content BLOB, server_id INTEGER, sort_seq INTEGER)')
        for local_id, seq in rows:
            conn.execute('INSERT INTO Msg_fixture VALUES (?,1,7,1800000000,?,NULL,NULL,NULL,?,?)',
                         (local_id, 'fictional message ' + str(local_id), local_id + 5000, seq))
        self.connections.append(conn)
        self.labels[id(conn)] = label
        return conn

    def tables(self):
        return [(conn, 'Msg_fixture') for conn in self.connections]

    def label(self, conn):
        return self.labels[id(conn)]

    def close(self):
        for conn in self.connections:
            conn.close()


class PaginationTests(unittest.TestCase):
    def setUp(self):
        self.shards = Shards()
        self.a = self.shards.add('message_0', [(1, 9), (2, 10), (3, 10)])
        self.b = self.shards.add('message_1', [(1, 10), (2, 10), (3, 8)])

    def tearDown(self):
        self.shards.close()

    @staticmethod
    def key(row):
        return (row['sort_seq'], row['shard'], row['local_id'])

    def page(self, cursor=None, limit=2):
        return worker.strict_rows(self.shards.tables(), cursor, limit, self.shards.label)

    def test_same_sequence_and_local_id_across_shards_are_not_lost(self):
        cursor, found = None, []
        for _ in range(10):
            rows, more = self.page(cursor)
            found.extend(self.key(row) for row in rows)
            if not rows:
                break
            cursor = self.key(rows[-1])
        expected = [(10, 'message_1', 2), (10, 'message_1', 1),
                    (10, 'message_0', 3), (10, 'message_0', 2),
                    (9, 'message_0', 1), (8, 'message_1', 3)]
        self.assertEqual(found, expected)
        self.assertEqual(len(found), len(set(found)))

    def test_new_messages_between_pages_do_not_shift_older_frontier(self):
        first, _ = self.page()
        self.b.execute('INSERT INTO Msg_fixture VALUES (4,1,7,1800000001,?,NULL,NULL,NULL,5004,11)', ('new fictional notice',))
        second, _ = self.page(self.key(first[-1]))
        self.assertEqual([self.key(row) for row in second], [(10, 'message_0', 3), (10, 'message_0', 2)])
        newest, _ = self.page()
        self.assertEqual(self.key(newest[0]), (11, 'message_1', 4))

    def test_forward_catchup_and_rotating_window_inspect_different_keys(self):
        head, _ = self.page(limit=1)
        latest = self.key(head[0])
        # Same-sequence arrivals on another shard retain their deterministic ordering.
        self.a.execute('INSERT INTO Msg_fixture VALUES (4,1,7,1800000001,?,NULL,NULL,NULL,5104,11)', ('fresh',))
        self.b.execute('INSERT INTO Msg_fixture VALUES (4,1,7,1800000001,?,NULL,NULL,NULL,5204,11)', ('fresh',))
        self.b.execute('INSERT INTO Msg_fixture VALUES (5,1,7,1800000000,?,NULL,NULL,NULL,5205,9)', ('delayed',))
        self.b.execute('INSERT INTO Msg_fixture VALUES (6,1,7,1600000000,?,NULL,NULL,NULL,5206,11)', ('outside window',))
        read_new = lambda key: worker.strict_rows(self.shards.tables(), key, 1, self.shards.label, 'newer', 1800000000)
        first, more = read_new(latest)
        self.assertTrue(more)
        self.assertEqual(self.key(first[0]), (11, 'message_0', 4))
        second, more = read_new(self.key(first[0]))
        self.assertFalse(more)
        self.assertEqual(self.key(second[0]), (11, 'message_1', 4))
        around_middle, _ = worker.strict_rows(self.shards.tables(), (10, 'message_0', 2), 2,
                                               self.shards.label, 'older', 1800000000)
        self.assertEqual(self.key(around_middle[0]), (9, 'message_1', 5))

    def test_exact_full_page_is_followed_by_empty_exhaustion(self):
        rows, more = self.page(limit=6)
        self.assertEqual(len(rows), 6)
        self.assertFalse(more)
        following, more = self.page(self.key(rows[-1]), 6)
        self.assertEqual(following, [])
        self.assertFalse(more)

    def test_history_reply_distinguishes_newest_key_from_exhausted_next_page(self):
        reader = worker.Reader.__new__(worker.Reader)
        reader.db = FakeDB()
        reader.db._shard_label = self.shards.label
        reader.db._shard_maps = lambda tables: {}
        reader.db._run_msg_query = lambda group, query: query(self.shards.tables())
        reader.groups, reader.names = {'fixture@chatroom': '合成群'}, {}
        account = 'wechat:wxid_fictional'
        reader.verify = Mock(return_value=account)
        request = {'action': 'history', 'accountId': account, 'groupId': 'fixture@chatroom', 'limit': 6}
        page = reader.handle(request)
        self.assertIsNone(page['nextCursor'])
        self.assertFalse(page['complete'])
        self.assertEqual(worker.parse_cursor(page['latestCursor']), (10, 'message_1', 2))
        self.b.execute('INSERT INTO Msg_fixture VALUES (5,1,7,1800000000,?,NULL,NULL,NULL,5305,11)', ('fresh',))
        fresh = reader.handle({**request, 'direction': 'newer', 'cursor': page['latestCursor'], 'since': 1800000000})
        self.assertEqual([message['message_id'] for message in fresh['messages']], ['s:5305'])
        self.assertIsNone(fresh['nextCursor'])
        self.assertEqual(worker.parse_cursor(fresh['latestCursor']), (11, 'message_1', 5))

    def test_missing_shard_table_fails_instead_of_returning_partial_history(self):
        self.b.execute('DROP TABLE Msg_fixture')
        with self.assertRaises(sqlite3.DatabaseError):
            self.page()

    def test_table_identifier_rejects_sql_injection(self):
        with self.assertRaises(worker.ReaderError):
            worker.strict_rows([(self.a, 'Msg_fixture; DROP TABLE Msg_fixture')], None, 2, self.shards.label)
        self.assertEqual(self.a.execute('SELECT count(*) FROM Msg_fixture').fetchone()[0], 3)


class CursorTests(unittest.TestCase):
    def test_round_trip_preserves_large_sequence(self):
        key = (18446744073709551, 'message__message_17.db', 123456)
        self.assertEqual(worker.parse_cursor(worker.encode_cursor(key)), key)

    def test_none_is_the_only_absent_cursor(self):
        self.assertIsNone(worker.parse_cursor(None))
        for cursor in ('', '!!', 123, 'a' * 1001):
            with self.subTest(cursor=repr(cursor)[:30]), self.assertRaises(worker.ReaderError):
                worker.parse_cursor(cursor)

    def test_malformed_shapes_and_boolean_numbers_rejected(self):
        for key in ([1, 'shard'], [1, 'shard', 1, 1], [True, 'shard', 1], [1, 'shard', False], ['1', 'shard', 1], [1, 123, 1], [1, 'x' * 201, 1], {'a': 1}):
            with self.subTest(key=key), self.assertRaises(worker.ReaderError):
                worker.parse_cursor(base64.urlsafe_b64encode(json.dumps(key).encode()).decode())


class FakeDB:
    wxid = 'wxid_fictional'

    def _msg_row_to_dict(self, row, maps):
        return {'sender_username': 'wxid_friend', 'content': row['message_content'],
                'type': '图片' if row['local_type'] == 3 else '文件/链接/卡片'}


class NormalizationTests(unittest.TestCase):
    def row(self, **overrides):
        return dict(local_id=1, shard='message__message_0.db', local_type=1,
                    create_time=1800000000, server_id=0, source='',
                    message_content='明天下午开会', **overrides)

    def normalize(self, row):
        return worker.normalize_row(FakeDB(), row, {}, 'fixture@chatroom', {'wxid_friend': '虚构成员'})

    def test_original_timestamp_and_sender_are_preserved(self):
        result = self.normalize(self.row())
        self.assertEqual(result['time'], 1800000000)
        self.assertEqual(result['user_id'], 'wechat:wxid_friend')
        self.assertEqual(result['sender']['nickname'], '虚构成员')
        self.assertEqual(result['message'][0]['data']['text'], '明天下午开会')

    def test_fallback_message_id_namespaces_shard(self):
        first = self.row()
        second = {**first, 'shard': 'message__message_1.db'}
        self.assertNotEqual(self.normalize(first)['message_id'], self.normalize(second)['message_id'])
        self.assertEqual(self.normalize(first)['message_id'], self.normalize(dict(first))['message_id'])

    def test_server_id_stays_stable_across_shard_movement(self):
        first = {**self.row(), 'server_id': 9007199254740993}
        second = {**first, 'shard': 'message__message_1.db', 'local_id': 100}
        self.assertEqual(self.normalize(first)['message_id'], 's:9007199254740993')
        self.assertEqual(self.normalize(first)['message_id'], self.normalize(second)['message_id'])

    def test_mentions_use_explicit_source_ids_and_all_marker(self):
        row = {**self.row(), 'source': '<msgsource><atuserlist>wxid_fictional,notify@all</atuserlist></msgsource>'}
        result = self.normalize(row)
        self.assertEqual([segment['data']['wechat'] for segment in result['message'] if segment['type'] == 'at'], ['wechat:wxid_fictional', 'all'])
        self.assertEqual(result['message'][-1]['data'], {'audience': 'all', 'truncated': False})

    def test_long_wechat_mentions_classify_the_tail_without_exporting_the_roster(self):
        first = ['wxid_other_' + str(i) for i in range(105)]
        for tail, expected in [(['wxid_fictional'], 'self'), (['notify@all'], 'all'),
                               (['wxid_fictional', 'notify@all'], 'all'), (['wxid_another'], 'others'),
                               (['unrecognized recipient'], 'unknown')]:
            with self.subTest(expected=expected, tail=tail):
                xml = '<msgsource><atuserlist>' + ','.join(first + tail) + '</atuserlist></msgsource>'
                result = self.normalize({**self.row(), 'source': xml.encode('utf-8')})
                self.assertEqual(result['message'][1:], [{'type': 'wechat_mentions',
                                  'data': {'audience': expected, 'truncated': True}}])

    def test_complete_list_at_the_old_limit_and_unreadable_source(self):
        ids = ['wxid_other_' + str(i) for i in range(100)]
        xml = '<msgsource><atuserlist>' + ','.join(ids) + '</atuserlist></msgsource>'
        segments = self.normalize({**self.row(), 'source': xml})['message']
        self.assertEqual(sum(s['type'] == 'at' for s in segments), 100)
        self.assertEqual(segments[-1]['data'], {'audience': 'others', 'truncated': False})
        malformed = self.normalize({**self.row(), 'source': '<msgsource><atuserlist>'})['message']
        self.assertEqual(malformed[-1]['data']['audience'], 'unknown')
        nested = '<msgsource><atuserlist>wxid_other</atuserlist><refermsg><msg><msgsource><atuserlist>notify@all</atuserlist></msgsource></msg></refermsg></msgsource>'
        self.assertEqual(self.normalize({**self.row(), 'source': nested})['message'][-1]['data']['audience'], 'others')

    def test_media_has_opaque_locator_and_raw_xml_is_not_displayed(self):
        row = {**self.row(), 'local_type': 3, 'message_content': '<msg><img aeskey="not-a-real-secret"/></msg>'}
        result = self.normalize(row)
        self.assertEqual(result['message'][0]['type'], 'image')
        self.assertTrue(result['message'][0]['data']['file'].startswith('wm1:'))
        self.assertNotIn('aeskey', json.dumps(result))

    def test_xml_entity_expansion_is_rejected(self):
        self.assertIsNone(worker.xml_root('<!DOCTYPE a [<!ENTITY value "fake">]><a>&value;</a>'))

    def test_malformed_xml_after_whitespace_does_not_expose_media_keys(self):
        row = {**self.row(), 'local_type': 3, 'message_content': ' \n<?xml version="1.0"?><msg><img aeskey="not-a-real-secret"/></msg>'}
        text = json.dumps(self.normalize(row))
        self.assertNotIn('aeskey', text)
        self.assertNotIn('not-a-real-secret', text)


class BoundDatabaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        class SyntheticVendorBase:
            wxid = 'wxid_fictional'
            def __init__(self, account, workdir):
                self.workdir = workdir
                self.account = account
                self.account_dir = workdir
            def _open(self, rel):
                self.last_connection = Mock()
                return self.last_connection
            def _find_weixin_pids(self):
                return [12345]
        self.reader = worker.Reader.__new__(worker.Reader)
        self.reader.module = types.SimpleNamespace(
            WeChatDB=SyntheticVendorBase,
            list_accounts=lambda: [{'wxid': 'wxid_fictional', 'account': 'wxid_fictional_0000'}])
        self.reader.temp = self.temp
        self.reader.refresh_groups = Mock()
        self.reader.connect('wechat:wxid_fictional')
        self.rel = os.path.join('message', 'message_0.db')
        self.stamp = Path(self.temp.name) / (self.rel.replace(os.sep, '__') + '.stamp')

    def tearDown(self):
        self.temp.cleanup()

    def test_failed_wal_merge_closes_connection_and_requests_retry(self):
        self.stamp.write_text('3,1,4096,2,8192,-1')
        database = self.stamp.with_suffix('')
        database.write_bytes(b'fictional cache data')
        with self.assertRaises(worker.ReaderError) as caught:
            self.reader.db._open(self.rel)
        self.assertEqual(caught.exception.code, 'READ_PENDING')
        self.reader.db.last_connection.close.assert_called_once()
        self.assertFalse(self.stamp.exists())
        self.assertEqual(database.read_bytes(), b'fictional cache data')

    def test_successful_wal_merge_keeps_connection_and_stamp(self):
        self.stamp.write_text('3,1,4096,2,8192,8')
        conn = self.reader.db._open(self.rel)
        conn.close.assert_not_called()
        self.assertTrue(self.stamp.exists())

    def test_keys_and_account_fallback_stay_disabled(self):
        db = self.reader.db
        self.assertEqual(db._load_key_cache('not-a-real-key-path'), {})
        self.assertIsNone(db._save_keys())
        self.assertIsNone(db._stable_key_file())
        self.assertFalse(db._try_other_accounts())
        self.assertFalse(db._select_account_by_keys({'fake-key'}))
        self.assertIsNone(db.extract_master_key())
        self.assertEqual([path.name for path in Path(self.temp.name).iterdir()], ['media'])

    def test_missing_bound_account_never_falls_back_to_another_account(self):
        original_db = self.reader.db
        self.reader.module.list_accounts = Mock(return_value=[{'wxid': 'wxid_other', 'account': 'wxid_other_0000'}])
        self.reader.refresh_groups.reset_mock()
        with self.assertRaises(worker.ReaderError) as caught:
            self.reader.connect('wechat:wxid_fictional')
        self.assertEqual(caught.exception.code, 'ACCOUNT_NOT_FOUND')
        self.assertIs(self.reader.db, original_db)
        self.reader.refresh_groups.assert_not_called()

    def test_no_accounts(self):
        self.reader.module.list_accounts = lambda: []
        with self.assertRaises(worker.ReaderError) as caught:
            self.reader.connect()
        self.assertEqual(caught.exception.code, 'ACCOUNT_NOT_FOUND')
        self.assertEqual(caught.exception.details, {})

    def test_bound_account_ignores_unrelated_directories_but_rejects_duplicates(self):
        own = {'wxid': 'wxid_fictional', 'account': 'wxid_fictional_0000'}
        accounts = [{'wxid': 'wxid_other', 'account': 'wxid_other_1234'}, own]
        self.reader.module.list_accounts = lambda: accounts
        self.reader.connect('wechat:wxid_fictional')
        self.assertEqual(self.reader.db.account, own['account'])
        accounts.append(dict(own, account='wxid_fictional_1111'))
        with self.assertRaises(worker.ReaderError) as caught:
            self.reader.connect('wechat:wxid_fictional')
        self.assertEqual(caught.exception.code, 'MULTIPLE_ACCOUNTS')
        self.assertEqual(caught.exception.details, {})

    def test_ambiguous_unbound_accounts_require_selection_then_connect_with_candidate_token(self):
        original_db = self.reader.db
        first = {'wxid': 'wxid_fictional', 'account': 'wxid_fictional_0000', 'last_activity': 200}
        second = {'wxid': 'wxid_other1234', 'account': 'wxid_other1234_9999', 'last_activity': 100}
        self.reader.module.list_accounts = Mock(return_value=[first, second])
        self.reader.refresh_groups.reset_mock()
        with self.assertRaises(worker.ReaderError) as caught:
            self.reader.connect()
        self.assertEqual(caught.exception.code, 'MULTIPLE_ACCOUNTS')
        self.assertIs(self.reader.db, original_db)
        self.reader.refresh_groups.assert_not_called()
        token = caught.exception.details['candidates'][1]['id']

        class MultiVendorBase:
            def __init__(self, account, workdir):
                self.account = account
                self.wxid = worker.re.sub(r'_\w{4}$', '', account)
                self.workdir = workdir
                self.account_dir = workdir
                if self.wxid != 'wxid_other1234':
                    raise worker.ReaderError('NOT_LOGGED_IN', '无法读取该微信账号，请确认已登录且微信版本受支持')
            def _find_weixin_pids(self):
                return [12345]

        self.reader.module.WeChatDB = MultiVendorBase
        # Picking the non-logged-in directory fails with NOT_LOGGED_IN and preserves candidates.
        wrong_token = caught.exception.details['candidates'][0]['id']
        with self.assertRaises(worker.ReaderError) as failed_pick:
            self.reader.connect(account_candidate_id=wrong_token)
        self.assertEqual(failed_pick.exception.code, 'NOT_LOGGED_IN')
        self.assertEqual(len(failed_pick.exception.details['candidates']), 2)
        self.assertIs(self.reader.db, original_db)

        # Picking an outdated/unknown token requests reselection with fresh candidates.
        with self.assertRaises(worker.ReaderError) as stale_pick:
            self.reader.connect(account_candidate_id='wc:ffffffffffffffff')
        self.assertEqual(stale_pick.exception.code, 'MULTIPLE_ACCOUNTS')
        self.assertEqual(len(stale_pick.exception.details['candidates']), 2)

        # Picking the logged-in candidate connects and binds that exact directory.
        self.reader.connect(account_candidate_id=token)
        self.assertEqual(self.reader.db.account, second['account'])
        self.assertEqual(self.reader.db.wxid, 'wxid_other1234')
        self.reader.refresh_groups.assert_called_once()

        # Cannot combine bound accountId with accountCandidateId.
        with self.assertRaises(worker.ReaderError) as invalid_combo:
            self.reader.connect('wechat:wxid_other1234', account_candidate_id=token)
        self.assertEqual(invalid_combo.exception.code, 'VALIDATION')

    def test_temporarily_unavailable_identity_stops_reads_without_claiming_account_changed(self):
        self.reader.validated_at = worker.time.monotonic() - 61
        self.reader.db.extract_keys = Mock(return_value={})
        self.reader.refresh_groups.reset_mock()
        with self.assertRaises(worker.ReaderError) as caught:
            self.reader.handle({'id': 'synthetic', 'action': 'groups', 'accountId': 'wechat:wxid_fictional'})
        self.assertEqual(caught.exception.code, 'IDENTITY_UNAVAILABLE')
        self.reader.refresh_groups.assert_not_called()


class SessionStartupTests(unittest.TestCase):
    def test_discovery_response_contains_only_masked_directory_metadata(self):
        reader = worker.Reader.__new__(worker.Reader)
        reader.db = None
        accounts = [{'account': f'wxid_synthetic1234_{i:04}', 'wxid': 'wxid_synthetic1234',
                     'path': 'C:/private/fixture', 'last_activity': 100 - i} for i in range(21)]
        reader.module = types.SimpleNamespace(list_accounts=lambda: accounts, WeChatDB=Mock())
        reader.close = Mock()
        output = Mock()
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(worker, 'Reader', return_value=reader), \
                patch.object(worker.sys, 'argv', ['worker.py', '--workdir', directory]), \
                patch.object(worker.sys, 'stdin', types.SimpleNamespace(buffer=io.BytesIO(b'{"id":1,"action":"status"}\n'))), \
                patch.object(worker.sys, 'stdout', output):
            worker.main()
        reader.module.WeChatDB.assert_not_called()
        line = output.write.call_args.args[0]
        self.assertNotIn('wxid_synthetic1234', line)
        self.assertNotIn('private', line)
        error = json.loads(line)['error']
        self.assertEqual(error['code'], 'MULTIPLE_ACCOUNTS')
        candidates = error['candidates']
        self.assertEqual(len(candidates), 20)
        self.assertEqual(len({a['maskedAccount'] for a in candidates}), 20)
        self.assertEqual(candidates[0]['lastActiveAt'], '1970-01-01T08:01:40+08:00')
        self.assertEqual(candidates[-1]['lastActiveAt'], '1970-01-01T08:01:21+08:00')
        self.assertRegex(candidates[0]['id'], r'^wc:[a-f0-9]{16}$')
        self.assertEqual(worker.build_candidates(accounts), candidates)

    def test_short_labels_and_unknown_activity(self):
        self.assertEqual(worker.masked_account('wxid_abcdef1234'), 'wxid_***1234')
        self.assertEqual(worker.masked_account('abfiction1234'), 'ab***1234')
        self.assertEqual(worker.masked_account('short'), '***')
        for invalid in (None, 0, -1, True, 'invalid', float('inf'), float('nan')):
            self.assertIsNone(worker.last_active_at(invalid))

    def test_eof_before_parent_registers_worker_does_not_initialize_cache(self):
        with tempfile.TemporaryDirectory() as directory, \
                patch.object(worker, 'Reader') as reader, \
                patch.object(worker.sys, 'argv', ['worker.py', '--workdir', directory]), \
                patch.object(worker.sys, 'stdin', types.SimpleNamespace(buffer=io.BytesIO())), \
                patch.object(worker.sys, 'stdout', Mock()):
            worker.main()
            reader.assert_not_called()
            self.assertEqual(list(Path(directory).iterdir()), [])


class RequestTests(unittest.TestCase):
    def setUp(self):
        self.reader = worker.Reader.__new__(worker.Reader)
        self.reader.db = FakeDB()
        self.reader.groups = {'fixture@chatroom': '虚构测试群'}
        self.reader.names = {}
        self.reader.verify = Mock(return_value='wechat:wxid_fictional')

    def test_send_and_arbitrary_arguments_rejected_before_any_database_read(self):
        for request in (
            {'id': 1, 'action': 'status', 'accountId': 'wechat:wxid_fictional', 'accountCandidateId': 'wc:0123456789abcdef'},
            {'id': 1, 'action': 'groups', 'accountCandidateId': 'wc:0123456789abcdef'},
            {'id': 1, 'action': 'status', 'accountCandidateId': 'not-a-valid-token'},
            {'id': 1, 'action': 'send'},
            {'id': 1, 'action': 'status', 'script': 'anything'},
            [],
            None,
        ):
            with self.subTest(request=request), self.assertRaises(worker.ReaderError):
                self.reader.handle(request)
        self.reader.verify.assert_not_called()

    def test_history_requires_explicit_account_binding(self):
        with self.assertRaises(worker.ReaderError):
            self.reader.handle({'id': 1, 'action': 'history', 'groupId': 'fixture@chatroom'})

    def test_unknown_group_rejected(self):
        with self.assertRaises(worker.ReaderError):
            self.reader.handle({'id': 1, 'action': 'history', 'accountId': 'wechat:wxid_fictional', 'groupId': 'unrelated@chatroom'})

    def test_invalid_page_limits_rejected(self):
        for limit in (0, -1, 101, True, 1.5, '100'):
            with self.subTest(limit=limit), self.assertRaises(worker.ReaderError):
                self.reader.handle({'id': 1, 'action': 'history', 'accountId': 'wechat:wxid_fictional', 'groupId': 'fixture@chatroom', 'limit': limit})

    def test_changed_account_is_rejected_by_verify(self):
        reader = worker.Reader.__new__(worker.Reader)
        reader.db = FakeDB()
        with self.assertRaises(worker.ReaderError) as caught:
            reader.verify('wechat:wxid_different')
        self.assertEqual(caught.exception.code, 'ACCOUNT_CHANGED')


if __name__ == '__main__':
    unittest.main()
