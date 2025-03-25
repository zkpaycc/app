resource "aws_iam_role" "ecs_task_execution_role" {
  name = "api-ecs-task-execution-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = {
        Service = "ecs-tasks.amazonaws.com"
      }
    }]
  })
}

resource "aws_iam_role_policy_attachment" "ecs_task_execution_policy" {
  role       = aws_iam_role.ecs_task_execution_role.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy_attachment" "ecr_policy" {
  role       = aws_iam_role.ecs_task_execution_role.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonEC2ContainerRegistryReadOnly"
}

# Add SSM access
resource "aws_iam_policy" "ssm_access" {
  name        = "api-ssm-access"
  description = "Allow ECS tasks to read SSM parameters"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = [
        "ssm:GetParameters",
        "ssm:GetParameter"
      ]
      Resource = "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/api/*"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "ssm_policy" {
  role       = aws_iam_role.ecs_task_execution_role.name
  policy_arn = aws_iam_policy.ssm_access.arn
}

# New IAM Role for Deployment Account
resource "aws_iam_role" "deployment_role" {
  name = "api-deployment-role"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Action    = "sts:AssumeRole"
      Effect    = "Allow"
      Principal = {
        AWS = "arn:aws:iam::${data.aws_caller_identity.current.account_id}:root" # Allow only the root account to assume this role
      }
    }]
  })
}

# Policy for Deployment Role
resource "aws_iam_policy" "deployment_policy" {
  name        = "api-deployment-policy"
  description = "Permissions for deploying ECS applications via GitHub Actions"

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow",
        Action   = [
          "ecs:RegisterTaskDefinition", # Required for registering new task definitions
          "ecs:DescribeTaskDefinition", # Required for describing existing task definitions
          "ecs:UpdateService", # Required for updating ECS services
          "ecs:DescribeServices" # Required for checking service status
        ],
        Resource = "*"
      },
      {
        Effect   = "Allow",
        Action   = [
          "ecr:GetAuthorizationToken", # Required for authenticating with ECR
          "ecr:BatchCheckLayerAvailability", # Required for checking layer availability
          "ecr:GetDownloadUrlForLayer", # Required for downloading layers
          "ecr:InitiateLayerUpload", # Required for starting layer uploads
          "ecr:UploadLayerPart", # Required for uploading individual parts of a layer
          "ecr:CompleteLayerUpload", # Required for completing layer uploads
          "ecr:PutImage" # Required for pushing the final image
        ],
        Resource = "*" # Applies to all ECR repositories
      },
      {
        Effect   = "Allow",
        Action   = [
          "ecr:DescribeRepositories", # Required for describing repositories
          "ecr:DescribeImages" # Required for describing images
        ],
        Resource = "*" # Applies to all ECR repositories
      },
      {
        Effect   = "Allow",
        Action   = "iam:PassRole", # Required to pass the ECS task execution role
        Resource = aws_iam_role.ecs_task_execution_role.arn # Specific to the ECS task execution role
      }
    ]
  })
}

# Attach Deployment Policy to Deployment Role
resource "aws_iam_role_policy_attachment" "deployment_policy_attachment" {
  role       = aws_iam_role.deployment_role.name
  policy_arn = aws_iam_policy.deployment_policy.arn
}

data "aws_caller_identity" "current" {}
