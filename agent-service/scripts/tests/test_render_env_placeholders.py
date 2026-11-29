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


DEPLOY = {"stack": "production", "gateway_private": "http://gateway.example.internal:8732"}


def test_an_unrouted_rollback_providers_placeholders_are_left_out():
    env = render_env.render("gateway", {
        "MODEL_PROVIDERS": "mistral",
        "PROVIDER_MISTRAL_BASE": "https://gateway.example.org/v1",
        "PROVIDER_HF_BILL_TO": "REPLACE-with-your-hf-org",
        "PROVIDER_HF_BASE": "https://router.example.org/v1",
        "PROVIDER_GATEWAY_BASE": "https://REPLACE-with-your-gateway/v1",
    }, {}, [], set(), DEPLOY)
    assert "PROVIDER_HF_BILL_TO" not in env and "PROVIDER_GATEWAY_BASE" not in env
    assert env["PROVIDER_HF_BASE"] == "https://router.example.org/v1"


def test_routing_to_a_provider_brings_back_the_refusal_of_its_placeholder():
    try:
        render_env.render("gateway", {"MODEL_PROVIDERS": "mistral,hf", "PROVIDER_HF_BILL_TO": "REPLACE-with-your-hf-org"},
                          {}, [], set(), DEPLOY)
    except SystemExit as stop:
        assert "PROVIDER_HF_BILL_TO" in str(stop)
    else:
        raise AssertionError("the render dropped a placeholder of a provider it routes to")


def test_a_placeholder_outside_any_provider_still_stops_the_render():
    try:
        render_env.render("gateway", {"MODEL_PROVIDERS": "mistral", "MODEL_UPSTREAM_BASE": "https://REPLACE-with-your-base/v1"},
                          {}, [], set(), DEPLOY)
    except SystemExit as stop:
        assert "MODEL_UPSTREAM_BASE" in str(stop)
    else:
        raise AssertionError("the render accepted a non-provider placeholder")
