# A release from CI (README.md, "Releasing from CI"). The alpha-web-release document runs the host's
# alpha-web-release with one argument, an image of var.image_repo by digest, and nothing else. A role that GitHub's OIDC
# token for var.release_github_subject can assume may send that document to this host and read its result: it cannot
# run any other command, read the env secret, or start another image.

resource "aws_ssm_document" "release" {
  name            = "${local.name}-release"
  document_type   = "Command"
  document_format = "JSON"
  content = jsonencode({
    schemaVersion = "2.2"
    description   = "Pulls an image of ${var.image_repo} by digest and restarts ${local.name}'s container on it"
    parameters = {
      image = {
        type           = "String"
        description    = "${var.image_repo}@sha256:<digest>"
        allowedPattern = "^${replace(var.image_repo, ".", "\\.")}@sha256:[0-9a-f]{64}$"
      }
    }
    mainSteps = [{
      action = "aws:runShellScript"
      name   = "release"
      inputs = {
        timeoutSeconds = "900"
        runCommand     = ["cloud-init status --wait >/dev/null", "/usr/local/sbin/alpha-web-release '{{ image }}'"]
      }
    }]
  })
}

data "aws_iam_openid_connect_provider" "github" {
  count = var.release_github_subject != "" ? 1 : 0
  url   = "https://token.actions.githubusercontent.com"
}

resource "aws_iam_role" "release" {
  count                = var.release_github_subject != "" ? 1 : 0
  name                 = "${local.name}-release"
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  max_session_duration = 3600
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Federated = data.aws_iam_openid_connect_provider.github[0].arn }
      Action    = "sts:AssumeRoleWithWebIdentity"
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = var.release_github_subject
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "release" {
  count = var.release_github_subject != "" ? 1 : 0
  name  = "${local.name}-release"
  role  = aws_iam_role.release[0].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "ssm:SendCommand"
        Resource = [aws_instance.host.arn, aws_ssm_document.release.arn]
      },
      {
        # Run Command's result calls take no resource narrower than the account.
        Effect   = "Allow"
        Action   = ["ssm:GetCommandInvocation", "ssm:ListCommandInvocations"]
        Resource = "*"
      },
    ]
  })
}
