resource "aws_ecs_cluster" "main" {
  name = "api-cluster"
}

resource "aws_ecs_task_definition" "api" {
  family                   = "api-task"
  network_mode             = "awsvpc"
  requires_compatibilities = ["FARGATE"]
  cpu                      = "256"
  memory                   = "512"

  container_definitions = jsonencode([{
    name  = "api"
    image = "340627406965.dkr.ecr.us-east-1.amazonaws.com/zkpay.api:latest"
    portMappings = [{
      containerPort = 3990
      hostPort      = 3990
    }]
    environment = [
      {
        name  = "NODE_ENV"
        value = "production"
      }
    ]
    secrets = [
      {
        name      = "SECRETS_JSON"
        valueFrom = "arn:aws:ssm:${var.aws_region}:${data.aws_caller_identity.current.account_id}:parameter/api/secrets"
      }
    ]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        "awslogs-group"         = aws_cloudwatch_log_group.api.name
        "awslogs-region"        = var.aws_region
        "awslogs-stream-prefix" = "api"
      }
    }
  }])

  execution_role_arn = aws_iam_role.ecs_task_execution_role.arn

  depends_on = [aws_cloudwatch_log_group.api]
}

resource "aws_ecs_service" "api" {
  name            = "api-service"
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.api.arn
  desired_count   = 1
  launch_type     = "FARGATE"

  network_configuration {
    subnets          = aws_subnet.public[*].id
    security_groups  = [aws_security_group.ecs.id]
    assign_public_ip = false # Disable public IP
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.main.arn
    container_name   = "api"
    container_port   = 3990
  }

  depends_on = [aws_lb_listener.https]
}

# VPC Endpoints for ECS to access AWS services without public IPs
resource "aws_vpc_endpoint" "ecr_dkr" {
  vpc_id              = aws_vpc.main.id
  service_name        = "com.amazonaws.${var.aws_region}.ecr.dkr"
  vpc_endpoint_type   = "Interface"
  security_group_ids  = [aws_security_group.ecs.id]
  subnet_ids          = aws_subnet.public[*].id
  private_dns_enabled = true
  tags = {
    Name = "api-ecr-dkr-endpoint"
  }
}

resource "aws_vpc_endpoint" "ecr_api" {
  vpc_id              = aws_vpc.main.id
  service_name        = "com.amazonaws.${var.aws_region}.ecr.api"
  vpc_endpoint_type   = "Interface"
  security_group_ids  = [aws_security_group.ecs.id]
  subnet_ids          = aws_subnet.public[*].id
  private_dns_enabled = true
  tags = {
    Name = "api-ecr-api-endpoint"
  }
}

resource "aws_vpc_endpoint" "ssm" {
  vpc_id              = aws_vpc.main.id
  service_name        = "com.amazonaws.${var.aws_region}.ssm" # Fixed typo from previous response
  vpc_endpoint_type   = "Interface"
  security_group_ids  = [aws_security_group.ecs.id]
  subnet_ids          = aws_subnet.public[*].id
  private_dns_enabled = true
  tags = {
    Name = "api-ssm-endpoint"
  }
}

resource "aws_vpc_endpoint" "logs" {
  vpc_id              = aws_vpc.main.id
  service_name        = "com.amazonaws.${var.aws_region}.logs"
  vpc_endpoint_type   = "Interface"
  security_group_ids  = [aws_security_group.ecs.id]
  subnet_ids          = aws_subnet.public[*].id
  private_dns_enabled = true
  tags = {
    Name = "api-logs-endpoint"
  }
}
