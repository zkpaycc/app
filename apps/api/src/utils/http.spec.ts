import axios from 'axios';
import { validateWebhookUrl } from './http';
import { BadRequestException } from '@nestjs/common';

jest.mock('axios');

describe('validateWebhookUrl', () => {
  const mockAxios = axios as jest.Mocked<typeof axios>;

  beforeEach(() => {
    jest.resetAllMocks();
  });

  describe('when Content-Length is present', () => {
    it('should accept URLs with Content-Length <= 100 KB', async () => {
      mockAxios.head.mockResolvedValue({
        headers: { 'content-length': '50000' }, // 50 KB
      });

      const url = 'https://example.com/valid-content-length';
      await expect(validateWebhookUrl(url)).resolves.toBe(true);
    });

    it('should reject URLs with Content-Length > 100 KB', async () => {
      mockAxios.head.mockResolvedValue({
        headers: { 'content-length': '102401' }, // 100 KB + 1 byte
      });

      const url = 'https://example.com/invalid-content-length';
      await expect(validateWebhookUrl(url)).rejects.toThrow(
        BadRequestException
      );
      await expect(validateWebhookUrl(url)).rejects.toThrow(
        'The webhook URL points to a resource that is too large'
      );
    });

    it('should reject URLs with invalid Content-Length', async () => {
      mockAxios.head.mockResolvedValue({
        headers: { 'content-length': 'invalid' }, // Non-numeric value
      });

      const url = 'https://example.com/invalid-content-length-header';
      await expect(validateWebhookUrl(url)).rejects.toThrow(
        BadRequestException
      );
      await expect(validateWebhookUrl(url)).rejects.toThrow(
        'The webhook URL has an invalid Content-Length header'
      );
    });
  });

  describe('when Content-Length is missing', () => {
    it('should accept URLs returning application/json', async () => {
      mockAxios.head.mockResolvedValue({
        headers: { 'content-type': 'application/json' },
      });

      const url = 'https://example.com/json-response';
      await expect(validateWebhookUrl(url)).resolves.toBe(true);
    });

    it('should accept URLs returning application/json with charset', async () => {
      mockAxios.head.mockResolvedValue({
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });

      const url = 'https://example.com/json-with-charset';
      await expect(validateWebhookUrl(url)).resolves.toBe(true);
    });

    it('should reject URLs not returning application/json', async () => {
      mockAxios.head.mockResolvedValue({
        headers: { 'content-type': 'text/html' },
      });

      const url = 'https://example.com/non-json-response';
      await expect(validateWebhookUrl(url)).rejects.toThrow(
        BadRequestException
      );
      await expect(validateWebhookUrl(url)).rejects.toThrow(
        'The webhook URL must either have a valid Content-Length or return application/json'
      );
    });

    it('should reject URLs with no Content-Length or Content-Type', async () => {
      mockAxios.head.mockResolvedValue({
        headers: {}, // Empty headers
      });

      const url = 'https://example.com/no-headers';
      await expect(validateWebhookUrl(url)).rejects.toThrow(
        BadRequestException
      );
      await expect(validateWebhookUrl(url)).rejects.toThrow(
        'The webhook URL must either have a valid Content-Length or return application/json'
      );
    });
  });

  describe('when the server is unreachable or invalid', () => {
    it('should reject URL', async () => {
      mockAxios.head.mockRejectedValue(new Error('a random error'));

      const url = 'https://example.com/network-error';
      await expect(validateWebhookUrl(url)).rejects.toThrow(
        BadRequestException
      );
      await expect(validateWebhookUrl(url)).rejects.toThrow(
        'The webhook URL is invalid or unreachable: a random error'
      );
    });
  });
});
