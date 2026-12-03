# Daily snapshots of the data volume, each kept 14 days, by Data Lifecycle Manager. The policy targets the volume by a
# tag only it carries (host.tf), and runs as this stack's own role rather than the account's shared default DLM role.
# README.md, Restoring the data volume, has the restore.

locals {
  # On the data volume: the policy's target. On each snapshot it makes: what the role may delete.
  snapshot_tag = "${local.name}-snapshots"
  volume_arns  = "arn:aws:ec2:${var.region}:${data.aws_caller_identity.this.account_id}:volume/*"
  # Snapshot ARNs carry no account.
  snapshot_arns = "arn:aws:ec2:${var.region}::snapshot/*"
}

resource "aws_iam_role" "snapshots" {
  name                 = "${local.name}-snapshots"
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "dlm.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

# The EBS snapshot actions DLM uses for a volume policy, and nothing for copies, fast restore, archiving or AMIs, which
# this policy does not use. Not the AWSDataLifecycleManagerServiceRole managed policy, which allows those on every
# volume and snapshot in the account.
resource "aws_iam_role_policy" "snapshots" {
  name = "${local.name}-snapshots"
  role = aws_iam_role.snapshots.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        # Unscoped: EC2's Describe actions support no resource ARN or tag condition. They read metadata only.
        Sid      = "DescribeOnly"
        Effect   = "Allow"
        Action   = ["ec2:DescribeVolumes", "ec2:DescribeInstances", "ec2:DescribeSnapshots"]
        Resource = "*"
      },
      {
        Sid       = "SnapshotTaggedVolumes"
        Effect    = "Allow"
        Action    = "ec2:CreateSnapshot"
        Resource  = local.volume_arns
        Condition = { StringEquals = { "aws:ResourceTag/${local.snapshot_tag}" = "daily" } }
      },
      {
        # The snapshot does not exist yet, so it has no tag or ID to scope by; the statement above limits which
        # volume it can be taken of, and CreateSnapshot needs both.
        Sid      = "TheNewSnapshot"
        Effect   = "Allow"
        Action   = "ec2:CreateSnapshot"
        Resource = local.snapshot_arns
      },
      {
        # Only as a snapshot is created, never an existing one: otherwise this role could tag any snapshot in the
        # region with the tag DeleteOwnSnapshots tests, and then delete it. DLM applies its tags on creation; the README's
        # first-run check is what proves this condition lets it.
        Sid       = "TagSnapshotsOnCreate"
        Effect    = "Allow"
        Action    = "ec2:CreateTags"
        Resource  = local.snapshot_arns
        Condition = { StringEquals = { "ec2:CreateAction" = ["CreateSnapshot", "CreateSnapshots"] } }
      },
      {
        Sid       = "DeleteOwnSnapshots"
        Effect    = "Allow"
        Action    = "ec2:DeleteSnapshot"
        Resource  = local.snapshot_arns
        Condition = { StringEquals = { "aws:ResourceTag/${local.snapshot_tag}" = "data" } }
      },
    ]
  })
}

resource "aws_dlm_lifecycle_policy" "data" {
  description        = "${local.name} data volume daily kept 14 days"
  execution_role_arn = aws_iam_role.snapshots.arn
  state              = "ENABLED"
  # The role's permissions exist before the first run.
  depends_on = [aws_iam_role_policy.snapshots]

  policy_details {
    resource_types = ["VOLUME"]
    target_tags    = { (local.snapshot_tag) = "daily" }

    schedule {
      name      = "daily"
      copy_tags = false
      create_rule {
        interval      = 24
        interval_unit = "HOURS"
        times         = ["03:00"]
      }
      retain_rule {
        interval      = 14
        interval_unit = "DAYS"
      }
      # The stack's own tags (project and any the organization adds), which DLM does not copy from the provider.
      tags_to_add = merge(local.tags, { (local.snapshot_tag) = "data" })
    }
  }
}
