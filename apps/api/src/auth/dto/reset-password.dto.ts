import { IsIn, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateIf } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { REGISTRATION_PASSWORD_PATTERN } from '@careerbridge/shared';

const PASSWORD_MESSAGE =
  'Password must be at least 8 characters and include an uppercase letter, a number, and a special character.';

export class ResetPasswordDto {
  @ApiProperty()
  @IsString()
  @MinLength(8)
  requestId!: string;

  @ApiPropertyOptional()
  @ValidateIf((dto: ResetPasswordDto) => dto.idToken === undefined || dto.otp !== undefined)
  @IsString()
  @MinLength(4)
  otp?: string;

  @ApiPropertyOptional({ description: 'Firebase ID token when the reset fell back to SMS' })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(4096)
  idToken?: string;

  @ApiProperty({ enum: ['CANDIDATE', 'EMPLOYER'] })
  @IsIn(['CANDIDATE', 'EMPLOYER'])
  accountType!: 'CANDIDATE' | 'EMPLOYER';

  @ApiProperty()
  @IsString()
  @MinLength(8, { message: PASSWORD_MESSAGE })
  @Matches(REGISTRATION_PASSWORD_PATTERN, { message: PASSWORD_MESSAGE })
  password!: string;
}

export class ResetSmsCheckDto {
  @ApiProperty()
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  requestId!: string;

  @ApiProperty({ example: '+919876543210' })
  @IsString()
  @Matches(/^\+[1-9]\d{7,14}$/, {
    message: 'Enter a valid mobile number with country code',
  })
  phone!: string;
}
