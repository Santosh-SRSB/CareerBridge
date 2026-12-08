import { IsBoolean, IsIn, IsObject, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { UNKNOWN_NUMBER_POLICIES } from './campaign.constants';

// The global ValidationPipe runs with forbidNonWhitelisted: every accepted property is declared here.

export class ConfigureCampaignDto {
  @IsOptional() @IsString() @MaxLength(200) phoneColumn?: string;
  @IsOptional() @IsString() @MaxLength(200) nameColumn?: string | null;
  @IsOptional() @IsString() @MaxLength(200) emailColumn?: string | null;
  @IsOptional() @IsString() @MaxLength(2) defaultCountry?: string;
  @IsOptional() @IsString() @MaxLength(64) templateId?: string | null;
  /** { "1": { source: "column"|"static"|"candidate_name", column?, staticValue?, fallback? } } */
  @IsOptional() @IsObject() variables?: Record<string, { source: string; column?: string; staticValue?: string; fallback?: string }> | null;
}

export class ConfirmCampaignDto {
  @IsString() @MinLength(3) @MaxLength(120) name!: string;
  /** Required: the admin explicitly confirms the send. */
  @IsBoolean() confirmSend!: boolean;
  @IsOptional() @IsBoolean() consentAttested?: boolean;
}

export class CreateTemplateDto {
  @IsString() @MaxLength(512) name!: string;
  @IsString() @MaxLength(12) language!: string;
  @IsOptional() @IsString() @MaxLength(20) category?: string;
}

export class UpdateTemplateDto {
  @IsOptional() @IsString() @MaxLength(120) displayName?: string | null;
  @IsOptional() @IsString() @MaxLength(20) category?: string;
  @IsOptional() @IsString() @MaxLength(120) headerText?: string | null;
  @IsOptional() @IsString() @MaxLength(1024) bodyText?: string | null;
  @IsOptional() @IsString() @MaxLength(120) footerText?: string | null;
  @IsOptional() @IsString() @MaxLength(60) ctaLabel?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) ctaUrl?: string | null;
  @IsOptional() variableMapping?: unknown;
  @IsOptional() @IsIn(['PENDING_REVIEW', 'APPROVED', 'REJECTED', 'PAUSED', 'DISABLED']) status?: 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'PAUSED' | 'DISABLED';
  @IsOptional() @IsBoolean() confirmApprovedByMeta?: boolean;
}

export class ActivateTemplateDto {
  @IsOptional() @IsBoolean() confirmManualApproval?: boolean;
}

export class UpdateSettingsDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsIn(UNKNOWN_NUMBER_POLICIES) unknownNumberPolicy?: (typeof UNKNOWN_NUMBER_POLICIES)[number];
  @IsOptional() ratePerSecond?: number;
  @IsOptional() concurrency?: number;
  @IsOptional() maxAttempts?: number;
  @IsOptional() @IsString() @Matches(/^[A-Za-z]{2}$/) defaultCountry?: string;
}

export class AddSuppressionDto {
  @IsString() @MinLength(6) @MaxLength(32) phone!: string;
  @IsOptional() @IsString() @MaxLength(300) note?: string;
}
