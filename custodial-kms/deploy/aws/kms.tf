# Symmetric, AWS-generated material, rotation off: rotation is the app's epoch rewrap to a new key, not KMS's own.
resource "aws_kms_key" "custodial" {
  description             = "${var.name_prefix} custodial master, ${var.stack}"
  key_usage               = "ENCRYPT_DECRYPT"
  enable_key_rotation     = false
  deletion_window_in_days = 30
  policy                  = data.aws_iam_policy_document.key.json
}

resource "aws_kms_alias" "custodial" {
  name          = "alias/${local.name}"
  target_key_id = aws_kms_key.custodial.key_id
}

# The default key policy hands every IAM principal with kms:* in the account the key, Decrypt included. This one keeps
# administration with the account and cryptography with the app's role, under the app's encryption context.
data "aws_iam_policy_document" "key" {
  statement {
    sid = "AccountAdministersButCannotDecrypt"
    principals {
      type        = "AWS"
      identifiers = [local.root_arn]
    }
    # No Encrypt, Decrypt, ReEncrypt or GenerateDataKey, and no CreateGrant: a grant would hand Decrypt to anyone.
    # PutKeyPolicy stays, so the account can still change this policy; the alarm reports every change.
    actions = [
      "kms:CancelKeyDeletion",
      "kms:CreateAlias",
      "kms:DeleteAlias",
      "kms:DescribeKey",
      "kms:DisableKey",
      "kms:EnableKey",
      "kms:GetKeyPolicy",
      "kms:GetKeyRotationStatus",
      "kms:ListAliases",
      "kms:ListGrants",
      "kms:ListKeyPolicies",
      "kms:ListResourceTags",
      "kms:PutKeyPolicy",
      "kms:RetireGrant",
      "kms:RevokeGrant",
      "kms:ScheduleKeyDeletion",
      "kms:TagResource",
      "kms:UntagResource",
      "kms:UpdateAlias",
      "kms:UpdateKeyDescription",
    ]
    resources = ["*"]
  }

  statement {
    sid = "AppSealsAndOpensOnlyUnderItsContext"
    principals {
      type        = "AWS"
      identifiers = [aws_iam_role.app.arn]
    }
    actions   = local.app_actions
    resources = ["*"]
    dynamic "condition" {
      for_each = local.context_conditions
      content {
        test     = condition.value.test
        variable = condition.value.variable
        values   = condition.value.values
      }
    }
  }

  # The app run off Vercel (deploy/aws's host role, docs/aws-org-standup.md step 7): the same calls under the same
  # context as the role above. Absent while the list is empty, so a Vercel-only stack's policy is unchanged.
  dynamic "statement" {
    for_each = length(var.app_principal_arns) > 0 ? [1] : []
    content {
      sid = "AppHostsSealAndOpenOnlyUnderItsContext"
      principals {
        type        = "AWS"
        identifiers = var.app_principal_arns
      }
      actions   = local.app_actions
      resources = ["*"]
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

  dynamic "statement" {
    for_each = length(var.rewrap_principal_arns) > 0 ? [1] : []
    content {
      sid = "RewrapCallerSealsOntoThisKey"
      principals {
        type        = "AWS"
        identifiers = var.rewrap_principal_arns
      }
      actions   = ["kms:ReEncryptTo"]
      resources = ["*"]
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
}

locals {
  # The calls custodialKms.ts makes: Encrypt, Decrypt, and ReEncrypt for the rewrap (From on the old key, To on the new).
  app_actions = ["kms:Encrypt", "kms:Decrypt", "kms:ReEncryptFrom", "kms:ReEncryptTo"]
  # Every call carries exactly the owner key. The Null test makes a call with no context fail rather than pass the
  # ForAllValues test vacuously.
  context_conditions = [
    { test = "Null", variable = "kms:EncryptionContext:${local.context_key}", values = ["false"] },
    { test = "ForAllValues:StringEquals", variable = "kms:EncryptionContextKeys", values = [local.context_key] },
  ]
}
