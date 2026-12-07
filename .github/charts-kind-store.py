"""CI only (.github/workflows/charts.yml): the kind rehearsal's secret store, printed as JSON for `kubectl apply -f -`.

A ClusterSecretStore named aws-secretsmanager, the name and kind both charts reference by default, backed by External
Secrets' fake provider. Each chart's remote secret is one entry whose value is a JSON object, read by property, the
shape an AWS Secrets Manager secret has. Every value is a CI dummy, apart from the sandbox's signing key and chat's
token, which the workflow makes per run and passes in WEBUI_SECRET_KEY and AGENT_SERVICE_TOKEN. Each remote secret
also holds OUTSIDE_KEY, which neither chart's allowlist names, so the rehearsal can check it never reaches a Secret.
"""

import json
import os

OUTSIDE_KEY = "CI_OUTSIDE_THE_ALLOWLIST"

remote = {
    "ci/alpha": {
        "DATABASE_URL": "postgres://alpha:ci-dummy-password@postgres:5432/alpha",
        "BETTER_AUTH_SECRET": "ci-dummy-auth-secret-not-for-use",
        "OPENAI_API_KEY": "mock-model-no-key",
        "AWS_ACCESS_KEY_ID": "cidummyaccesskey",
        "AWS_SECRET_ACCESS_KEY": "ci-dummy-secret-access-key",
        "AGENT_SERVICE_TOKEN": os.environ["AGENT_SERVICE_TOKEN"],
        OUTSIDE_KEY: "ci-dummy-must-not-be-synced",
    },
    "ci/sandbox": {
        "WEBUI_SECRET_KEY": os.environ["WEBUI_SECRET_KEY"],
        OUTSIDE_KEY: "ci-dummy-must-not-be-synced",
    },
}

store = {
    "apiVersion": "external-secrets.io/v1",
    "kind": "ClusterSecretStore",
    "metadata": {"name": "aws-secretsmanager"},
    "spec": {
        "provider": {
            "fake": {"data": [{"key": key, "value": json.dumps(values)} for key, values in remote.items()]}
        }
    },
}
print(json.dumps(store))
