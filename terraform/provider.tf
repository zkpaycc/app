provider "aws" {
  region  = var.aws_region
  profile = "zkpay"
}

terraform {
  backend "s3" {
    bucket         = "zkpay-terraform-state"  # Match the bucket name from state.tf
    key            = "terraform.tfstate"      # Path within the bucket
    region         = "us-east-1"              # Must match provider region
    dynamodb_table = "zkpay-terraform-locks"  # Match the DynamoDB table name
    profile        = "zkpay"                  # Match the provider profile
  }
}