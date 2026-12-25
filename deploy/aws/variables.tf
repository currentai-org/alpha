variable "stack" {
  description = "The stack's name: web in the default workspace, the workspace's name in any other"
  type        = string
  default     = "web"
}

variable "region" {
  type    = string
  default = "eu-central-1"
}

variable "vpc_cidr" {
  description = "The stack's own VPC. The org-AWS packet's other roots use 10.10 to 10.12, 10.20, 10.21 and 10.30."
  type        = string
  default     = "10.40.0.0/16"
}

variable "instance_type" {
  description = "The web host. Graviton (arm64): the image is published for amd64 and arm64. deploy/SIZING.md sizes it."
  type        = string
  default     = "t4g.small"
}

variable "db_instance_class" {
  type    = string
  default = "db.t4g.micro"
}

variable "db_storage_gb" {
  type    = number
  default = 20
}

variable "postgres_version" {
  description = "Major version only: RDS picks the minor and upgrades it in the maintenance window"
  type        = string
  default     = "17"
}

variable "db_backup_days" {
  description = "Days RDS keeps automated backups (point-in-time restore inside them)"
  type        = number
  default     = 7
}

variable "database" {
  description = "rds: this stack's own RDS Postgres. external: the DATABASE_URL in the app's env (Neon, another Postgres), and no RDS here."
  type        = string
  default     = "rds"
  validation {
    condition     = contains(["rds", "external"], var.database)
    error_message = "database is rds or external."
  }
}

variable "files" {
  description = "s3: this stack's own bucket. external: the file backend the app's env names (CUSTODIAL_STORAGE_BACKEND and its keys), and no bucket here."
  type        = string
  default     = "s3"
  validation {
    condition     = contains(["s3", "external"], var.files)
    error_message = "files is s3 or external."
  }
}

variable "role" {
  description = "web: the app, serving on the host's port 3000. worker: the same image running build/cli/worker.mjs, the background jobs and long tasks of a web on the same database, with no port (../compose.yaml's worker service)."
  type        = string
  default     = "web"
  validation {
    condition     = contains(["web", "worker"], var.role)
    error_message = "role is web or worker."
  }
}

variable "disposable" {
  description = "A rehearsal stack: the database can be deleted with no final snapshot and the bucket with its files. Never true for a stack holding people's data."
  type        = bool
  default     = false
}

variable "ami" {
  description = "Empty reads Amazon Linux 2023's current arm64 image"
  type        = string
  default     = ""
}

variable "extra_tags" {
  description = "Tags an organization's tag policy requires (owner, cost centre), added to every resource. project and stack are fixed: IAM conditions match them."
  type        = map(string)
  default     = {}
}

variable "permissions_boundary_arn" {
  description = "A permissions boundary the organization requires on every role, or null."
  type        = string
  default     = null
}

variable "iam_path" {
  description = "The path the roles are created under."
  type        = string
  default     = "/"
}

variable "custodial_key_arns" {
  description = "The custodial KMS keys the app's config names (CUSTODIAL_MASTER_KMS_KEYS), plus any old key a move is still rewrapping from. Off Vercel the app's KMS client uses this host's role, so the role may Encrypt, Decrypt and ReEncrypt with them under the app's encryption context. Each key's own policy must also admit host_role_arn (custodial-kms's app_principal_arns). Empty adds nothing."
  type        = list(string)
  default     = []
}

variable "release_github_subject" {
  description = "The GitHub Actions OIDC subject allowed to release this stack, such as repo:<owner>/<repo>:environment:worker-production. It gets a role that may only run the alpha-web-release document on this host, with an image of image_repo by digest. The account needs GitHub's OIDC provider (token.actions.githubusercontent.com) already. Empty adds nothing, and releases stay with stack.sh."
  type        = string
  default     = ""
}

variable "image_repo" {
  description = "The only image a CI release may start on this host, by digest."
  type        = string
  default     = "ghcr.io/currentai-org/alpha"
}
