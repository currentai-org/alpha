# An optional copy of the snapshot bucket that no one can delete early, this account's admins and root user included:
# AWS Backup takes a daily recovery point of the bucket into a vault with Vault Lock in compliance mode. Each
# recovery point is kept vault_lock_days, then expires, which is when a person's erasure completes in it; the
# variable is capped at retention_days so the privacy notice's number still holds.
#
# For vault_lock_changeable_days after the apply (the grace time, at least 3) the lock can still be removed. After
# that, neither the lock nor the vault can be removed until the last recovery point expires. Recovery points cannot
# be deleted early even during the grace time; only the lock itself can.

resource "aws_backup_vault" "locked" {
  count = var.vault_lock_days > 0 ? 1 : 0
  name  = local.name
}

resource "aws_backup_vault_lock_configuration" "locked" {
  count               = length(aws_backup_vault.locked)
  backup_vault_name   = aws_backup_vault.locked[0].name
  min_retention_days  = var.vault_lock_days
  max_retention_days  = var.vault_lock_days
  changeable_for_days = var.vault_lock_changeable_days
}

resource "aws_iam_role" "vault" {
  count                = length(aws_backup_vault.locked)
  name                 = "${local.name}-vault"
  path                 = var.iam_path
  permissions_boundary = var.permissions_boundary_arn
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "backup.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

# AWS's own policy for backing up S3 through AWS Backup: it reads the bucket and its versions, and nothing else.
resource "aws_iam_role_policy_attachment" "vault" {
  count      = length(aws_iam_role.vault)
  role       = aws_iam_role.vault[0].name
  policy_arn = "arn:aws:iam::aws:policy/AWSBackupServiceRolePolicyForS3Backup"
}

resource "aws_backup_plan" "locked" {
  count = length(aws_backup_vault.locked)
  name  = local.name
  rule {
    rule_name         = "daily"
    target_vault_name = aws_backup_vault.locked[0].name
    schedule          = var.vault_schedule
    lifecycle {
      delete_after = var.vault_lock_days
    }
  }
}

resource "aws_backup_selection" "locked" {
  count        = length(aws_backup_plan.locked)
  name         = local.name
  plan_id      = aws_backup_plan.locked[0].id
  iam_role_arn = aws_iam_role.vault[0].arn
  resources    = [aws_s3_bucket.backup.arn]
}
