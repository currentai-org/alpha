variable "region" {
  type    = string
  default = "eu-central-1"
}

variable "github_repository" {
  type        = string
  default     = "currentai-org/currentbot"
  description = "The repository whose release-dev.yml may use the role."
}

variable "github_subject_prefix" {
  type        = string
  description = "What GitHub's tokens for that repository start their subject with: sub_claim_prefix from `gh api repos/<owner>/<repo>/actions/oidc/customization/sub`. For a repository made after 2026-07-15 it holds the owner's and the repository's ids."
  validation {
    condition     = can(regex("^repo:[^:*?]+$", var.github_subject_prefix))
    error_message = "Give the prefix GitHub prints, such as repo:<owner>@<id>/<repo>@<id>, with no wildcard."
  }
}

variable "iam_path" {
  type    = string
  default = "/"
}

variable "permissions_boundary_arn" {
  type    = string
  default = null
}
