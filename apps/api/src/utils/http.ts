import axios from 'axios';
import { BadRequestException } from '@nestjs/common';

const MAX_CONTENT_LENGTH = 100 * 1024; // 100 KB

export const validateWebhookUrl = async (url: string): Promise<boolean> => {
  // Fetch headers using the helper function
  const headers = await fetchWebhookHeaders(url);

  // Extract the Content-Length and Content-Type headers
  const contentLength = headers['content-length'];
  const contentType = headers['content-type'] || '';

  // Case 1: Content-Length is present
  if (contentLength) {
    const sizeInBytes = parseInt(contentLength, 10);
    if (isNaN(sizeInBytes)) {
      throw new BadRequestException(
        'The webhook URL has an invalid Content-Length header'
      );
    }
    if (sizeInBytes <= MAX_CONTENT_LENGTH) {
      return true; // Accept if within the size limit
    }
    throw new BadRequestException(
      'The webhook URL points to a resource that is too large'
    );
  }

  // Case 2: Content-Length is missing, check if it's a JSON response
  if (contentType.toLowerCase().includes('application/json')) {
    return true; // Accept if it's a JSON response
  }

  // Case 3: Neither condition is met
  throw new BadRequestException(
    'The webhook URL must either have a valid Content-Length or return application/json'
  );
};

const fetchWebhookHeaders = async (url: string) => {
  try {
    const response = await axios.head(url, { timeout: 5000 }); // 5-second timeout
    return response.headers;
  } catch (error) {
    const message = (error as any)?.message || '';
    throw new BadRequestException(
      `The webhook URL is invalid or unreachable: ${message}`
    );
  }
};
