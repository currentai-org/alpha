# Who may use the role, and on what. Run by .github/workflows/aws-standup-portability.yml against a mock AWS:
# no credentials, and nothing is created.
mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_iam_openid_connect_provider" {
    defaults = { arn = "arn:aws:iam::111111111111:oidc-provider/token.actions.githubusercontent.com" }
  }
  mock_data "aws_instance" {
    defaults = { tags = { "currentbot:images-bucket" = "mock-dev-images" } }
  }
}

variables {
  github_subject_prefix = "repo:owner@1/bot@2"
  github_repository     = "owner/bot"
}

run "only_the_release_workflow_on_main_may_use_it" {
  command = plan
  assert {
    condition = jsondecode(aws_iam_role.release.assume_role_policy).Statement[0].Condition == {
      StringEquals = {
        "token.actions.githubusercontent.com:aud"              = "sts.amazonaws.com"
        "token.actions.githubusercontent.com:sub"              = "repo:owner@1/bot@2:ref:refs/heads/main"
        "token.actions.githubusercontent.com:job_workflow_ref" = "owner/bot/.github/workflows/release-dev.yml@refs/heads/main"
      }
    }
    error_message = "The role must trust release-dev.yml as it is on main, and nothing else."
  }
}

run "it_runs_commands_on_the_dev_host_alone" {
  command = plan
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.release.policy).Statement :
      endswith(s.Resource, "::document/AWS-RunShellScript") || try(s.Condition.StringEquals["aws:ResourceTag/Name"], "") == "currentbot-dev"
      if s.Action == "ssm:SendCommand"
    ])
    error_message = "Every host the role may send a command to must be tagged Name=currentbot-dev."
  }
  assert {
    condition = alltrue([
      for s in jsondecode(aws_iam_role_policy.release.policy).Statement :
      contains(["FindTheHostAndReadResults", "ShellOnTheDevHost"], s.Sid) || !strcontains(jsonencode(s.Resource), ":instance/") && jsonencode(s.Resource) != "\"*\""
    ])
    error_message = "Only the two read calls that AWS cannot limit may have the resource *."
  }
  assert {
    condition = [
      for r in flatten([for s in jsondecode(aws_iam_role_policy.release.policy).Statement : s.Resource]) :
      r if strcontains(r, "prd")
    ] == ["arn:aws:ssm:eu-central-1:111111111111:parameter/currentbot-prd/config"]
    error_message = "Of production, the role may read the settings parameter only."
  }
}

run "a_subject_with_a_wildcard_is_refused" {
  command = plan
  variables {
    github_subject_prefix = "repo:owner*"
  }
  expect_failures = [var.github_subject_prefix]
}
