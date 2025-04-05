import { ApiProperty } from '@nestjs/swagger';

export class CreateAuthResponse {
  @ApiProperty({
    description: `Authentication token used to access authorized endpoints.`,
    example: `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIweDczOUZDQjI5QTVjOEUxZTdFRDQ4Mjc3NjBiOGM3Y2U5QzFlMmRiREYiLCJpYXQiOjE3NDM3Nzg1MzQsImV4cCI6MTc0Mzc3ODU0M30.oAnLe4YPjKLTkDl08VHsGqkvDqiDEeEAARA-O-eqxjM`,
  })
  token: string;

  @ApiProperty({
    description: `Duration (in seconds) until the token expires.`,
    example: '10',
  })
  expiresIn: number;
}
