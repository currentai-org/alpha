# What each host of the adopted stack may read. Run by deploy/aws/standup/secrets-out-of-state.test.sh with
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
