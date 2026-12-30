# What each host of the adopted stack may read, and where each may connect. Run by deploy/aws/standup/secrets-out-of-state.test.sh with
# -var-file=adopted.tfvars, against a mock AWS: no credentials, and nothing is created.
mock_provider "aws" {
  mock_data "aws_caller_identity" {
    defaults = { account_id = "111111111111" }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_availability_zones" {
    defaults = { names = ["eu-central-1a", "eu-central-1b"] }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::111111111111:role/mock" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:eu-central-1:111111111111:key/00000000-0000-0000-0000-000000000000", key_id = "00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::mock-images" }
  }
  mock_resource "aws_sns_topic" {
    defaults = { arn = "arn:aws:sns:eu-central-1:111111111111:mock" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:eu-central-1:111111111111:log-group:mock" }
  }
}

run "adopted_hosts" {
  command = apply

  assert {
    condition     = contains(output.parameters["prd"], "/currentbot-prd/GHCR_PULL_TOKEN")
    error_message = "prd's host pulls the bot's image from the registry, so it must be allowed to read its registry token."
  }
  assert {
    condition     = !anytrue([for p in output.parameters["dev"] : endswith(p, "/GHCR_PULL_TOKEN")])
    error_message = "dev's host has no registry login, so nothing should let it read a registry token."
  }
}

run "only_https_goes_out" {
  command = apply

  assert {
    condition     = alltrue([for env in ["prd", "dev"] : join(",", output.outbound[env]) == "tcp 443 0.0.0.0/0"])
    error_message = "without private_link_to, a host may open HTTPS connections and nothing else."
  }
}

run "a_private_link_opens_one_port_to_one_address" {
  command = apply

  variables {
    bots = {
      prd = { name = "currentbot", fixed_address = true, host_parameters = ["GHCR_PULL_TOKEN"], private_link_to = "192.0.2.10" }
      dev = {}
    }
  }

  assert {
    condition     = join(",", output.outbound["prd"]) == "tcp 443 0.0.0.0/0,udp 51820 192.0.2.10/32"
    error_message = "private_link_to adds WireGuard to that address alone."
  }
  assert {
    condition     = join(",", output.outbound["dev"]) == "tcp 443 0.0.0.0/0"
    error_message = "one environment's private link must not open another's host."
  }
}

run "a_private_link_names_one_address" {
  command = plan

  variables {
    bots = {
      prd = { name = "currentbot", fixed_address = true, host_parameters = ["GHCR_PULL_TOKEN"], private_link_to = "192.0.2.0/24" }
    }
  }

  expect_failures = [var.bots]
}
