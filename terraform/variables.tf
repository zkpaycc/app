variable "aws_region" {
  default = "us-east-1"
}

variable "db_username" {
  description = "Database master username"
  type        = string
  sensitive   = true
  default     = "root"
}

variable "db_password" {
  description = "Database master password"
  type        = string
  sensitive   = true
}

variable "redis_url" {
  description = "Redis connection url"
  type        = string
  sensitive   = true
}

variable "domain_name" {
  default = "zkpay.cc"
}

variable "subdomain" {
  default = "api"
}
