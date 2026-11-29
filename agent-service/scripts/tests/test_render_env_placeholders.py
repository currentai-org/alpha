"""render_env.py refuses a role env that still holds one of the toml's placeholders, bare or inside a URL."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "deploy" / "aws" / "agent"))
import render_env


def test_a_bare_placeholder_is_one():
    assert render_env.is_placeholder("REPLACE-with-your-hf-org")


def test_a_url_whose_host_is_a_placeholder_is_one():
    assert render_env.is_placeholder("https://REPLACE-with-your-mistral-gateway/v1")
    assert render_env.is_placeholder("http://REPLACE-agent-proxy.internal:8732")


def test_a_real_address_is_not_one_even_when_its_path_says_replace():
    assert not render_env.is_placeholder("https://gateway.example.org/v1")
    assert not render_env.is_placeholder("https://gateway.example.org/REPLACE")
    assert not render_env.is_placeholder("")


def test_the_render_refuses_a_gateway_env_left_on_a_placeholder_url():
    try:
        render_env.render("gateway", {"PROVIDER_MISTRAL_BASE": "https://REPLACE-with-your-mistral-gateway/v1"},
                          {}, [], set(), {"stack": "develop", "gateway_private": "http://gateway.example.internal:8732"})
    except SystemExit as stop:
        assert "PROVIDER_MISTRAL_BASE" in str(stop)
    else:
        raise AssertionError("the render accepted a placeholder URL")
