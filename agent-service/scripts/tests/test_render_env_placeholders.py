"""render_env.py refuses a role env that still holds one of the toml's placeholders, bare or inside a URL."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "deploy" / "aws" / "agent"))
import render_env

DEPLOY = {"stack": "develop", "e2b_api_url": "http://e2b.example.internal:3000",
          "e2b_sandbox_url": "http://e2b.example.internal:3002"}


def test_a_bare_placeholder_is_one():
    assert render_env.is_placeholder("REPLACE-with-your-hf-org")


def test_a_url_whose_host_is_a_placeholder_is_one():
    assert render_env.is_placeholder("https://REPLACE-with-your-base/v1")
    assert render_env.is_placeholder("http://REPLACE-agent-proxy.internal:8732")


def test_a_real_address_is_not_one_even_when_its_path_says_replace():
    assert not render_env.is_placeholder("https://sandbox.example.org/v1")
    assert not render_env.is_placeholder("https://sandbox.example.org/REPLACE")
    assert not render_env.is_placeholder("")


def test_the_render_refuses_an_agent_env_left_on_a_placeholder_url():
    try:
        render_env.render("agent", {"AGENT_EGRESS_ALLOW_HOSTS": "https://REPLACE-with-your-host/v1"},
                          {}, [], set(), DEPLOY)
    except SystemExit as stop:
        assert "AGENT_EGRESS_ALLOW_HOSTS" in str(stop)
    else:
        raise AssertionError("the render accepted a placeholder URL")


def test_the_agent_env_names_the_e2b_host_and_no_model_gateway():
    env = render_env.render("agent", {}, {}, [], set(), DEPLOY)
    assert env["E2B_API_URL"] == DEPLOY["e2b_api_url"] and env["E2B_SANDBOX_URL"] == DEPLOY["e2b_sandbox_url"]
    assert not [k for k in env if "GATEWAY" in k or k == "AGENT_MODEL_PROXY_URL"]


def test_the_tracked_agent_table_renders_with_every_key_it_names():
    toml_env = render_env.tomllib.loads(render_env.TOML["agent"].read_text()).get("env", {})
    names, optional = render_env.stack_keys("agent", "production")
    secrets = dict.fromkeys(names, "set-in-doppler")
    secrets["ACP_PERMISSION_POLICY"] = "staged"
    env = render_env.render("agent", toml_env, secrets, names, optional, dict(DEPLOY, stack="production"))
    assert env["AGENT_SANDBOX_BACKEND"] == "e2b"
