import { IsBoolean, IsEmail, IsIn, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { AuthPurpose, OtpChannel, PREFERRED_LANGUAGES, REGISTRATION_PASSWORD_PATTERN } from '@careerbridge/shared';

const PASSWORD_MESSAGE =
  'Password must be at least 8 characters and include an uppercase letter, a number, and a special character.';

export class RequestOtpDto {
  @ApiProperty({ enum: ['MOBILE', 'EMAIL'] })
  @IsIn(['MOBILE', 'EMAIL'])
  channel: OtpChannel;

  @ApiProperty({ enum: ['LOGIN', 'REGISTER', 'RESET_PASSWORD'] })
  @IsIn(['LOGIN', 'REGISTER', 'RESET_PASSWORD'])
  purpose: AuthPurpose;

  @ApiProperty({ enum: ['CANDIDATE', 'EMPLOYER'] })
  @IsIn(['CANDIDATE', 'EMPLOYER'])
  accountType: 'CANDIDATE' | 'EMPLOYER';

  @ApiPropertyOptional({ example: '+919876543210' })
  @ValidateIf((dto: RequestOtpDto) => dto.channel === 'MOBILE' || (dto.purpose === 'REGISTER' && Boolean(dto.phone)))
  @IsString()
  @Matches(/^\+[1-9]\d{7,14}$/, {
    message: 'Enter a valid mobile number with country code',
  })
  phone?: string;

  @ApiPropertyOptional()
  @ValidateIf((dto: RequestOtpDto) => dto.channel === 'EMAIL' || dto.purpose === 'REGISTER')
  @IsEmail({}, { message: 'Enter a valid email address.' })
  email?: string;

  @ApiPropertyOptional()
  @ValidateIf((dto: RequestOtpDto) => dto.purpose === 'REGISTER')
  @IsString()
  @MinLength(2, { message: 'Enter your name.' })
  @Matches(/^[a-zA-Z\s.'-]+$/, { message: 'Name should only contain letters and spaces.' })
  fullName?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  location?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(2)
  state?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MinLength(2)
  city?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsIn([...PREFERRED_LANGUAGES], { message: 'Select a preferred language.' })
  preferredLanguage?: string;

  @ApiPropertyOptional()
  @ValidateIf((dto: RequestOtpDto) => dto.purpose === 'REGISTER' && dto.accountType === 'EMPLOYER')
  @IsString()
  @MinLength(2, { message: 'Enter your company name.' })
  companyName?: string;

  /** Employer registration: GSTIN verified on the registration form. */
  @ApiPropertyOptional({ example: '27AAPFU0939F1ZV' })
  @ValidateIf((dto: RequestOtpDto) => dto.purpose === 'REGISTER' && dto.accountType === 'EMPLOYER')
  @IsString()
  @Matches(/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/i, {
    message: 'Enter a valid 15-character GSTIN.',
  })
  gstNumber?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  industry?: string;

  @ApiPropertyOptional()
  @ValidateIf(
    (dto: RequestOtpDto) =>
      dto.purpose === 'REGISTER' &&
      (dto.accountType === 'EMPLOYER' || dto.accountType === 'CANDIDATE'),
  )
  @IsString()
  @Matches(REGISTRATION_PASSWORD_PATTERN, { message: PASSWORD_MESSAGE })
  password?: string;

  /** Explicit WhatsApp interview-notification consent (candidates only). Default false. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  whatsappOptIn?: boolean;

  /** Registration only: an earlier unverified OTP request that stops being verifiable once this one is issued. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(64)
  replacesRequestId?: string;

  /** Candidate registration only: referral code from /register?ref= */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(30)
  referralCode?: string;
}
