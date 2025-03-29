import { ValidationPipe, BadRequestException } from '@nestjs/common';
import { ValidationError } from 'class-validator';

export const validationPipe = new ValidationPipe({
  // Transform payload to DTO class instance
  transform: true,
  // Strip unknown properties from the DTO
  whitelist: true,
  // Return 400 if unknown properties are present
  forbidNonWhitelisted: true,
  // Stop at the first validation error
  stopAtFirstError: true,
  // Custom exception factory to normalize error response
  exceptionFactory: (validationErrors: ValidationError[] = []) => {
    // Extract the first error message (or customize to join multiple if needed)
    const message = validationErrors
      .map((error) => Object.values(error.constraints || {})[0])
      .join(', ');

    // Return a consistent BadRequestException format
    return new BadRequestException({
      message, // Single string instead of array
      error: 'Bad Request',
      statusCode: 400,
    });
  },
});
