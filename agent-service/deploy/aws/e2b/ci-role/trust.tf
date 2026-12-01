# Who may assume each CI role: the deploy workflow at var.alpha.workflow, restricted by GitHub OIDC sub and
# job_workflow_ref. When var.use_github_environments is false (repo-level secrets/variables without GitHub
# Environments), sub matches ref:refs/heads/main and ref:refs/tags/v* so pull requests still never match.

locals {
  github_trusts = merge(
    { for k, v in local.roles : "e2b-${k}" => { alpha_environment = v.alpha_environment, alpha_refs = v.alpha_refs } },
    { for k, v in local.agent_stacks : "agent-${k}" => { alpha_environment = v.alpha_environment, alpha_refs = v.alpha_refs } },
  )
}

data "aws_iam_policy_document" "github_trust" {
  for_each = local.github_trusts

  statement {
    sid     = "Alpha"
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.oidc_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = var.use_github_environments ? "StringEquals" : "StringLike"
      variable = "token.actions.githubusercontent.com:sub"
      values = (
        var.use_github_environments
        ? ["${var.alpha.subject_prefix}:environment:${coalesce(var.alpha.environment, each.value.alpha_environment)}"]
        : [for r in coalesce(var.alpha.refs, each.value.alpha_refs) : "${var.alpha.subject_prefix}:ref:${r}"]
      )
    }
    condition {
      test     = "StringLike"
      variable = "token.actions.githubusercontent.com:job_workflow_ref"
      values   = [for r in coalesce(var.alpha.refs, each.value.alpha_refs) : "${var.alpha.workflow}@${r}"]
    }
  }
}
