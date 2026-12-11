import asyncio
import json

from trussium_agent_harness.relay_client import HarnessRelayClient


def test_relay_client_ws_url_and_replay_protection():
    async def handler(cmd):
        return {"echo": cmd.get("action")}

    client = HarnessRelayClient(
        cloud_url="https://trussiumhq.com",
        token="tok-123",
        harness_id="macbook-tim",
        handler=handler,
    )
    assert client.ws_url() == "wss://trussiumhq.com/v1/harness/connect?harness_id=macbook-tim"

    res1 = json.loads(asyncio.run(client.process_message(json.dumps({"id": "1", "seq": 1, "action": "ping"}))))
    assert res1 == {"id": "1", "result": {"echo": "ping"}}

    res2 = json.loads(asyncio.run(client.process_message(json.dumps({"id": "2", "seq": 1, "action": "ping"}))))
    assert res2 == {"id": "2", "error": "replayed_seq"}
