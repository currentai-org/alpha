variable "stack" {
  description = "Deployment name: preview, production, or an instance. Must match the workspace (default is preview)."
  type        = string
  default     = "preview"
}

variable "region" {
  description = "The key's region. The encryption context carries a person's id into CloudTrail, so keep it in the EU."
  type        = string
  default     = "eu-central-1"
}

variable "name_prefix" {
  description = "Prefix of the alias, role and alarm names."
  type        = string
  default     = "aipotluck"
}

variable "vercel_team" {
  description = "Vercel team slug: the OIDC issuer is oidc.vercel.com/<team> in team issuer mode."
  type        = string
}

variable "vercel_projects" {
  description = "Vercel projects whose deployments may assume the role: www and alpha are separate projects serving one app."
  type        = list(string)
  validation {
    condition     = length(var.vercel_projects) > 0
    error_message = "name at least one Vercel project."
  }
}

variable "vercel_environment" {
  description = "Vercel environment whose deployments may assume the role: preview or production."
  type        = string
  validation {
    condition     = contains(["preview", "production"], var.vercel_environment)
    error_message = "vercel_environment is preview or production."
  }
}

variable "create_oidc_provider" {
  description = "Create the account's Vercel OIDC provider. An account has one per issuer, so only the first stack applied in it creates it; the rest read it."
  type        = bool
  default     = false
}

variable "previous_key_arns" {
  description = "Keys this deployment's files are still sealed under, during a move to this key. The role may Decrypt and ReEncrypt from them, under the same context condition, until the rewrap finishes; then empty it. Each old key's own policy must also allow this role (README.md)."
  type        = list(string)
  default     = []
}

variable "alarm_email" {
  description = "Address subscribed to the key-change alarm topic. Empty creates the topic with no subscriber."
  type        = string
  default     = ""
}

variable "rewrap_principal_arns" {
  description = "Principals that run a rewrap onto this key from a laptop (docs/aws-org-standup.md, step 6). They may ReEncryptTo this key, under the same context condition. Each also needs kms:ReEncryptFrom on every old key in an identity policy of its own when the old key is in another account, and the old key must be in this key's region: ReEncrypt cannot cross regions (docs/aws-org-standup.md, step 6). Empty it when the rewrap finishes."
  type        = list(string)
  default     = []
}

variable "app_principal_arns" {
  description = "Roles outside Vercel that run the app, such as deploy/aws's host_role_arn (docs/aws-org-standup.md, step 7). The key policy lets them Encrypt, Decrypt, ReEncryptFrom and ReEncryptTo this key under the same context condition as the Vercel role. A role in another account also needs the same actions on this key ARN in an identity policy of its own (deploy/aws's custodial_key_arns). Empty adds nothing."
  type        = list(string)
  default     = []
}

variable "extra_tags" {
  description = "Tags an organization's tag policy requires (owner, cost centre), added to every resource."
  type        = map(string)
  default     = {}
}

variable "permissions_boundary_arn" {
  description = "A permissions boundary the organization requires on every role, or null."
  type        = string
  default     = null
}

variable "iam_path" {
  description = "The path the role is created under."
  type        = string
  default     = "/"
}
