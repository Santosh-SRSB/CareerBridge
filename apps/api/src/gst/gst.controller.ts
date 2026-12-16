import { Controller, Get, Post, Body, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { UserType } from '../prisma/client';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { Public } from '../common/decorators/public.decorator';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { VerifyGstDto } from './dto/verify-gst.dto';
import { GstService } from './gst.service';

@ApiTags('gst')
@ApiBearerAuth()
@Controller('gst')
@UseGuards(RolesGuard)
export class GstController {
  constructor(private readonly gst: GstService) {}

  /** Internal configuration health — no secrets. Employer roles only. */
  @Get('health')
  @Roles(UserType.EMPLOYER_ADMIN, UserType.EMPLOYER_RECRUITER)
  @Throttle({ default: { limit: 20, ttl: 60000 } })
  health() {
    return this.gst.health();
  }

  /**
   * Public GSTIN lookup for employer registration (throttled).
   * Authenticated employer calls also work and attach the user id to the audit row.
   */
  @Public()
  @Post('verify')
  @Throttle({ default: { limit: 8, ttl: 60000 } })
  verify(@Body() dto: VerifyGstDto, @CurrentUser() user?: { id: string }) {
    return this.gst.verify(dto.gstin, user?.id);
  }
}
