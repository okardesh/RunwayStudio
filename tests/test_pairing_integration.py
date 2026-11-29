"""Exercise this Studio/Robot client with the real Runway PR #31 server.

Set RUNWAY_SERVER_REPO to that checkout; the CI workflow pins its exact commit.
All licenses, credentials, workflows and servers are isolated synthetic test data.
"""
import json
import os
from pathlib import Path
import selectors
import socket
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.request
from unittest.mock import patch

import pytest

STUDIO = Path(__file__).resolve().parents[1]
SERVER_ROOT = os.environ.get('RUNWAY_SERVER_REPO')
pytestmark = pytest.mark.skipif(not SERVER_ROOT, reason='Set RUNWAY_SERVER_REPO to the Runway PR #31 checkout.')


def call(base, path, body=None, headers=None, method='POST'):
    request = urllib.request.Request(base + path, data=json.dumps(body).encode() if body is not None else None,
                                     headers={'Content-Type': 'application/json', **(headers or {})}, method=method)
    try:
        response = urllib.request.urlopen(request, timeout=10)
    except urllib.error.HTTPError as error:
        response = error
    with response:
        return response.status, json.loads(response.read() or b'{}')


def event(process, name, timeout=20):
    deadline = time.monotonic() + timeout
    selector = selectors.DefaultSelector()
    selector.register(process.stdout, selectors.EVENT_READ)
    try:
        while time.monotonic() < deadline:
            if selector.select(timeout=max(0, deadline - time.monotonic())):
                line = process.stdout.readline()
                if not line:
                    raise AssertionError('Robot client exited unexpectedly.')
                data = json.loads(line)
                assert 'claimToken' not in line and 'apiKey' not in line, 'Private credential reached the public status stream.'
                if data['event'] == name:
                    return data
        raise AssertionError('Timed out waiting for robot event: ' + name)
    finally:
        selector.close()


def test_real_pairing_approval_signed_delivery_callback_and_reconnect(tmp_path):
    root = Path(SERVER_ROOT).resolve()
    sys.path.insert(0, str(root))
    from trial_license import issue_trial_key
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        port = sock.getsockname()[1]
    base = f'http://127.0.0.1:{port}'
    server_data = tmp_path / 'server'
    server_data.mkdir()
    env = {**os.environ, 'PORT': str(port), 'RUNWAY_BIND_HOST': '127.0.0.1', 'RUNWAY_DATA_DIR': str(server_data),
           'RUNWAY_AUTH': 'on', 'RUNWAY_MS_SIGNIN': 'off', 'RUNWAY_LICENSE_KEY': 'integration-only-signing-key',
           'RUNWAY_PUBLIC_URL': base, 'RUNWAY_ALLOWED_ORIGINS': '', 'RUNWAY_OPEN_ROBOT_PAIRING': ''}
    log = (tmp_path / 'server.log').open('w')
    server = subprocess.Popen([sys.executable, str(root / 'script_server.py')], cwd=server_data, env=env, stdout=log, stderr=log)
    robot = None
    try:
        deadline = time.monotonic() + 30
        while True:
            try:
                if call(base, '/api/auth/status', method='GET')[0] == 200:
                    break
            except OSError:
                pass
            if server.poll() is not None or time.monotonic() > deadline:
                pytest.fail('Runway test server did not start.')
            time.sleep(.1)
        status, setup = call(base, '/api/auth/setup', {'name': 'Pair Admin', 'email': 'admin@example.test', 'password': 'integration-admin-pass'})
        assert status == 200
        admin = {'X-Runway-Session': setup['token']}
        with patch.dict(os.environ, {'RUNWAY_LICENSE_KEY': env['RUNWAY_LICENSE_KEY']}):
            license_key = issue_trial_key('default')
        assert call(base, '/api/admin/license/trial/activate', {'licenseKey': license_key}, admin)[0] == 200
        robot = subprocess.Popen(['node', str(STUDIO / 'tests/live-client.cjs')], cwd=STUDIO,
                                 env={**os.environ, 'RUNWAY_PAIR_TEST_BASE': base, 'RUNWAY_PAIR_TEST_DATA': str(tmp_path)},
                                 stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, bufsize=1)
        shown = event(robot, 'code')['status']
        assert shown['code'] and shown['deviceName'] == 'integration-robot'
        assert call(base, '/api/admin/robot-pairing/lookup', {'code': shown['code']})[0] == 401
        assert call(base, '/api/admin/users/create', {'email': 'user@example.test', 'role': 'User', 'password': 'integration-user-pass'}, admin)[0] == 200
        user = {'X-Runway-Session': call(base, '/api/auth/login', {'email': 'user@example.test', 'password': 'integration-user-pass'})[1]['token']}
        assert call(base, '/api/admin/robot-pairing/approve', {'code': shown['code']}, user)[0] == 403
        status, preview = call(base, '/api/admin/robot-pairing/lookup', {'code': shown['code']}, admin)
        assert status == 200 and preview['listenerUrl'] == shown['listenerUrl']
        assert call(base, '/api/admin/robot-pairing/approve', {'code': shown['code'], 'pairingId': preview['pairingId']}, admin)[0] == 200
        assert event(robot, 'connected')['sameCredential'] is True
        credential_bytes = (tmp_path / 'test-credentials.json').read_text()
        assert 'claimToken' not in credential_bytes and 'apiKey' not in credential_bytes
        robot.stdin.write('scope\n'); robot.stdin.flush()
        assert event(robot, 'scope')['status'] == 401
        robot.stdin.write('heartbeat\n'); robot.stdin.flush()
        assert event(robot, 'heartbeat')['state'] == 'connected'
        with sqlite3.connect(server_data / 'runway_workflows.sqlite') as conn:
            conn.execute("INSERT INTO rpa_workflows (id,organization_id,name,version,definition,published_at) VALUES ('paired-workflow','default','Pairing integration','1','{}',0)")
        status, job = call(base, '/api/rpa/jobs/trigger', {'workflowId': 'paired-workflow', 'botId': 'integration-robot'}, admin)
        assert status == 202, job
        completed = event(robot, 'job')
        assert completed['status'] == 200
        status, result = call(base, '/api/rpa/jobs/' + completed['jobId'], headers=admin, method='GET')
        assert status == 200 and result['job']['status'] == 'success'
        robot.stdin.write('reconnect\n'); robot.stdin.flush()
        assert event(robot, 'connected')['sameCredential'] is True
        with sqlite3.connect(server_data / 'runway_workflows.sqlite') as conn:
            assert conn.execute("SELECT COUNT(*) FROM robot_pairings WHERE state='issued'").fetchone()[0] == 1
            assert conn.execute("SELECT robot_licenses_used FROM license_state WHERE organization_id='default'").fetchone()[0] == 1
        robot.stdin.write('quit\n'); robot.stdin.close()
        robot.wait(timeout=10)
        assert robot.returncode == 0
    finally:
        if robot and robot.poll() is None:
            robot.terminate(); robot.wait(timeout=10)
        server.terminate(); server.wait(timeout=10)
        log.close()
