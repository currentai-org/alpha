# E2B Embed for the agent sandbox: the whole E2B runtime on one VM per stack, in the environment's own AWS account.
# Applied only from merged main.

terraform {
  required_version = "~> 1.13" # OpenTofu: the encryption block and the lock file's providers are OpenTofu's
  # State holds Embed's admin token and team key, so it lives in the account's own versioned bucket, never on a
  # laptop. The bucket and region are passed at init (README), which keeps the account id out of source.
  backend "s3" {
    key          = "e2b/terraform.tfstate"
    encrypt      = true
    use_lockfile = true
  }
  # On top of the bucket's own encryption, OpenTofu encrypts state and saved plans with a KMS key the account's admin
  # creates before the first apply (docs/aws-org-standup.md, step 0), so reading the bucket alone yields no secret.
  encryption {
    key_provider "aws_kms" "state" {
      kms_key_id = var.state_kms_key
      region     = var.region
      key_spec   = "AES_256"
    }
    method "aes_gcm" "state" {
      keys = key_provider.aws_kms.state
    }
    state {
      method   = method.aes_gcm.state
      enforced = true
    }
    plan {
      method   = method.aes_gcm.state
      enforced = true
    }
  }
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 6.33, < 7.0"
    }
  }
}

provider "aws" {
  region = var.region
  default_tags {
    tags = local.tags
  }
}

# Each stack has its own workspace, and so its own state: default is develop, `production` is production. The two
# must agree, or an apply could rename one stack's live host into the other's.
resource "terraform_data" "stack_matches_workspace" {
  lifecycle {
    precondition {
      condition     = var.stack == (terraform.workspace == "default" ? "develop" : terraform.workspace)
      error_message = "stack ${var.stack} does not match workspace ${terraform.workspace}: select the workspace that holds this stack's state (README, A second machine)."
    }
  }
}

locals {
  # develop keeps the bare prefix, so adding a stack replaces nothing of it.
  name = var.stack == "develop" ? var.name_prefix : "${var.name_prefix}-${var.stack}"
  # project and backend are matched by the CI roles' IAM conditions (ci-role/), so they are fixed here.
  tags = merge(var.extra_tags, { project = "agent-sandbox", backend = "e2b", stack = var.stack })
}

# A cutover boots from a baked image that keeps the old stack's team key on its disk, so the new stack reads that key
# from the old stack's parameter and state agrees with the host. Otherwise Embed mints one.
data "aws_ssm_parameter" "team_key_source" {
  count           = var.team_key_from_stack == "" ? 0 : 1
  name            = "/${var.team_key_from_stack}/team-api-key"
  with_decryption = true
}

module "e2b" {
  # Pinned: a moving ref would change the stack under a run that is meant to be compared with another.
  source = "github.com/e2b-dev/infra//embed/terraform/aws?ref=bca4b33e4424de61f6eb4faf249d282485413dd5"

  name          = local.name
  instance_type = var.instance_type
  ami           = var.ami
  team_api_key  = var.team_key_from_stack == "" ? "" : data.aws_ssm_parameter.team_key_source[0].value
  # develop: 5120 pages, 10 GiB of the xlarge's 16, ten running 1024 MiB sandboxes; Embed's 2048 default
  # held two. production.tfvars sets its own. Written to the host's .env at first boot only; a live host takes a new
  # count by editing /opt/e2b/.env and re-running `up` (README, Changing the hugepage count).
  hugepages = var.hugepages
  # Embed refuses to start below 20 GiB free on /, and a paused sandbox snapshots to this disk, twice: about 0.8 GB
  # a pause, under template storage and /orchestrator/build. Orphaned snapshots would fill the disk within days;
  # snapshot-janitor.tf deletes them. A live volume grows in place: modify-volume, then growpart and
  # resize2fs on the host.
  root_volume_size_gb = var.root_volume_size_gb
  # No public address may reach 3000-3002. The agent instance reaches them over a VPC peering, admitted by a rule its
  # own root adds that names the agent's security group (../agent/network.tf). The module requires one client CIDR,
  # so it gets 192.0.2.1, a documentation address (RFC 5737) that no packet can come from.
  client_cidrs = ["192.0.2.1/32"]
  tags         = local.tags
}

# The team key, where the agent pair's deploy and the engineer read it. Written by this apply from what Embed minted
# (or the cutover's source), so nobody carries the key through a shell.
resource "aws_ssm_parameter" "team_key" {
  name   = "/${local.name}/team-api-key"
  type   = "SecureString"
  value  = module.e2b.e2b_api_key
  key_id = "alias/aws/ssm"
}

data "aws_security_group" "e2b" {
  name       = local.name
  depends_on = [module.e2b]
}

data "aws_iam_role" "e2b" {
  name       = local.name
  depends_on = [module.e2b]
}
