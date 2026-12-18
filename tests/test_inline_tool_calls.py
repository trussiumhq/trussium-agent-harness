from trussium_agent_harness.loop import _extract_inline_tool_calls


def test_extracts_multiple_nested_inline_tool_calls() -> None:
    text = '''
{"name": "browser_navigate", "arguments": {"url": "https://example.com"}}
{"name": "browser_type", "arguments": {"selector": "input[type='text']", "text": "value with } brace"}}
'''

    calls = _extract_inline_tool_calls(text, {"browser_navigate", "browser_type"})

    assert calls == [
        {
            "id": "inline-1",
            "name": "browser_navigate",
            "arguments": {"url": "https://example.com"},
        },
        {
            "id": "inline-2",
            "name": "browser_type",
            "arguments": {"selector": "input[type='text']", "text": "value with } brace"},
        },
    ]


def test_ignores_unadvertised_inline_tool_calls() -> None:
    text = '{"name": "run_command", "arguments": {"command": "pwd"}}'

    assert _extract_inline_tool_calls(text, {"browser_screenshot"}) == []
