import 'package:dsh_client/dsh_client.dart';
import 'package:test/test.dart';

import 'support/fake_dsh.dart';

void main() {
  test('updateQueue sends the atomic send-now action over RPC', () async {
    final host = await FakeDsh.start();
    addTearDown(host.close);
    host.handlers['session/updateQueue'] = (args) => {
      'ok': true,
      'value': {'accepted': true},
    };
    final client = await DshClient.connect(
      baseUri: host.baseUri,
      token: FakeDsh.token,
    );
    addTearDown(client.close);

    await client.updateQueue('session-1', 'message-1', sendNow: true);

    final call = host.rpcCalls.singleWhere(
      (call) => call['method'] == 'session/updateQueue',
    );
    expect(call['payload'], {
      'args': {
        'request': {
          'sessionId': 'session-1',
          'itemId': 'message-1',
          'action': {'kind': 'send-now'},
        },
      },
    });
  });
}
