variable "preset" {
  description = "Which answers file to boot: presets/<preset>.env"
  type        = string
  validation {
    condition     = contains(["box-provider", "laptop-offline", "my-cloud"], var.preset)
    error_message = "preset is box-provider, laptop-offline or my-cloud."
  }
}

variable "tag" {
  description = "The release tag to clone, without the v (e.g. 0.3.0-preview.12)"
  type        = string
  validation {
    condition     = can(regex("^[0-9]+\\.[0-9]+\\.[0-9]+(-[0-9A-Za-z.]+)?$", var.tag))
    error_message = "tag is a version such as 0.3.0-preview.12, without the v."
  }
}

variable "image" {
  description = "The web image pinned by digest (ghcr.io/currentai-org/alpha@sha256:...), resolved from the tag by selfhost.sh"
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.image))
    error_message = "image is pinned by digest: ...@sha256:<64 hex>."
  }
}

variable "caddy_image" {
  description = "The Caddy image pinned by digest, resolved by selfhost.sh"
  type        = string
  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.caddy_image))
    error_message = "caddy_image is pinned by digest."
  }
}

variable "instance_type" {
  description = "Sized from deploy/features.json's boxes for the preset, with room for the OS (selfhost.sh picks it)"
  type        = string
}

variable "disk_gb" {
  description = "Root volume size; the README asks for about 10 GB free"
  type        = number
  default     = 30
}

variable "domain" {
  description = "Each preset is served at <preset>.<domain>"
  type        = string
  default     = "selfhost.aipotluck.org"
}

variable "update_channel" {
  description = "ALPHA_UPDATE_CHANNEL for deploy/update.sh's hourly timer: preview follows every pre-release, stable only X.Y.Z, off installs no timer"
  type        = string
  default     = "preview"
  validation {
    condition     = contains(["preview", "stable", "off"], var.update_channel)
    error_message = "update_channel is preview, stable or off."
  }
}

variable "daily_request_cap" {
  description = "GLOBAL_DAILY_REQUEST_CAP on the host: chat turns a day across the site, guests included, since the key is paid"
  type        = number
  default     = 300
  validation {
    condition     = var.daily_request_cap > 0
    error_message = "daily_request_cap must be above 0; 0 would mean no cap."
  }
}

variable "region" {
  type    = string
  default = "eu-central-1"
}

variable "vpc_cidr" {
  type    = string
  default = "10.42.0.0/16"
}
