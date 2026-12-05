import { BadRequestException, Controller, Get, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { EventStatus, EventsRepository } from '../db/events.repository';

const STATUSES: EventStatus[] = ['pending', 'processing', 'succeeded', 'failed'];

/** Read endpoints for the operations page, plus manual retry. */
@Controller()
export class EventsController {
  constructor(private readonly repo: EventsRepository) {}

  @Get('events')
  async list(
    @Query('limit') limit?: string,
    @Query('offset') offset?: string,
    @Query('status') status?: string,
    @Query('q') q?: string,
  ) {
    const n = Math.min(Math.max(Number(limit) || 100, 1), 1000);
    const skip = Math.max(Number(offset) || 0, 0);
    if (status && !STATUSES.includes(status as EventStatus)) throw new BadRequestException('unknown status');
    if (q && q.length > 200) throw new BadRequestException('search term too long');
    const page = await this.repo.list({ limit: n, offset: skip, status: status as EventStatus | undefined, search: q });
    return { stats: await this.repo.stats(), total: page.total, events: page.events };
  }

  @Get('events/:id')
  async one(@Param('id') id: string) {
    const event = await this.repo.findOne(id);
    if (!event) throw new NotFoundException(`no event ${id}`);
    return {
      event,
      attempts: await this.repo.attempts(id),
      processedOrder: await this.repo.processedOrder(id),
    };
  }

  /** Gives a permanently failed event a fresh retry budget. Attempt numbers keep counting up. */
  @Post('events/:id/retry')
  async retry(@Param('id') id: string) {
    const event = await this.repo.manualRetry(id);
    if (!event) {
      const exists = await this.repo.findOne(id);
      if (!exists) throw new NotFoundException(`no event ${id}`);
      throw new BadRequestException(`event ${id} is ${exists.status}; only failed events can be retried`);
    }
    return { eventId: id, status: event.status };
  }

  @Get('health')
  health() {
    return { ok: true };
  }
}
