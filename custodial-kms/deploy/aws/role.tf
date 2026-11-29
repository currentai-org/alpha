# Vercel signs a token per deployment; the role trusts only this project's deployments in this one environment.
resource "aws_iam_openid_connect_provider" "vercel" {
  count          = var.create_oidc_provider ? 1 : 0
  url            = "https://${local.issuer_host}"
  client_id_list = [local.audience]
}

data "aws_iam_openid_connect_provider" "vercel" {
  count = var.create_oidc_provider ? 0 : 1
  url   = "https://${local.issuer_host}"
}

locals {
  provider_arn = var.create_oidc_provider ? aws_iam_openid_connect_provider.vercel[0].arn : data.aws_iam_openid_connect_provider.vercel[0].arn
}

data "aws_iam_policy_document" "trust" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.provider_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.issuer_host}:aud"
      values   = [local.audience]
    }
    condition {
      test     = "StringEquals"
      variable = "${local.issuer_host}:sub"
      values   = local.subjects
    }
  }
}

resource "aws_iam_role" "app" {
  name                 = "${var.name_prefix}-custodial-kms-${var.stack}"
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  description          = "Vercel ${var.vercel_environment} deployments of ${join(", ", var.vercel_projects)}: the ${var.stack} custodial key only"
  assume_role_policy   = data.aws_iam_policy_document.trust.json
  max_session_duration = 3600
}

# The key policy already admits this role to its own key. The identity policy repeats it, and adds the keys a move is
# rewrapping away from: a key in another account needs both sides to allow the call.
data "aws_iam_policy_document" "app" {
  statement {
    sid       = "CustodialKeys"
    actions   = local.app_actions
    resources = concat([aws_kms_key.custodial.arn], var.previous_key_arns)
    dynamic "condition" {
      for_each = local.context_conditions
      content {
        test     = condition.value.test
        variable = condition.value.variable
        values   = condition.value.values
      }
    }
  }
}

resource "aws_iam_role_policy" "app" {
  name   = "custodial-kms"
  role   = aws_iam_role.app.id
  policy = data.aws_iam_policy_document.app.json
}
