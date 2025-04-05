import { BadRequestException, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { SiweMessage } from 'siwe';

const oneDayInSeconds = 86400;
const sevenDaysInSeconds = 604800;

@Injectable()
export class AuthService {
  constructor(
    private readonly configService: ConfigService,
    private readonly jwtService: JwtService
  ) {}

  async verifySiweAndGenerateToken(
    message: string,
    signature: string
  ): Promise<{ token: string; expiresIn: number }> {
    const siweMessage = this.parseAndValidateMessage(message);
    await this.verifySignature(siweMessage, signature);

    const { token, expiresIn } = this.generateJwtWithSiweExpiry(siweMessage);

    return { token, expiresIn };
  }

  private parseAndValidateMessage(message: string): SiweMessage {
    let siweMessage: SiweMessage;
    try {
      siweMessage = new SiweMessage(message);
    } catch (error) {
      throw new BadRequestException(`Invalid SIWE message: ${(error as Error)?.message}`);
    }

    if (
      siweMessage.expirationTime &&
      new Date(siweMessage.expirationTime) <= new Date()
    ) {
      throw new BadRequestException('Cannot set expiration time in the past');
    }

    return siweMessage;
  }

  private async verifySignature(siweMessage: SiweMessage, signature: string) {
    try {
      const reponse = await siweMessage.verify({ signature });
      const recoveredAddress = reponse.data.address;

      if (
        recoveredAddress.toLowerCase() !== siweMessage.address.toLowerCase()
      ) {
        throw new BadRequestException('Address mismatch');
      }
    } catch (err) {
      throw new BadRequestException(
        `Signature verification failed: ${(err as any).error?.type}`
      );
    }
  }

  private generateJwtWithSiweExpiry(siweMessage: SiweMessage): {
    token: string;
    expiresIn: number;
  } {
    const payload = { sub: siweMessage.address };

    // Calculate expiresIn based on SIWE message expiration time
    let expiresIn = oneDayInSeconds; // Default to 1 day
    // set expiresIn = expirationTime if present
    if (siweMessage.expirationTime) {
      const expirationTime = new Date(siweMessage.expirationTime!).getTime();
      expiresIn = Math.floor((expirationTime - Date.now()) / 1000);
    }
    // Enforce maximum token duration (e.g., 7 days)
    expiresIn = Math.min(
      expiresIn,
      this.configService.get<number>('MAX_JWT_EXPIRY') || sevenDaysInSeconds
    );

    const token = this.jwtService.sign(payload, { expiresIn });
    return { token, expiresIn };
  }
}
