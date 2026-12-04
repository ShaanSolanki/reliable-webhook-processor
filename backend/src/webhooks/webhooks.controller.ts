import { Body, Controller, HttpCode, HttpStatus, Post } from '@nestjs/common';
import { EventsRepository } from '../db/events.repository';
import { WebhookDto } from './webhook.dto';

@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly repo: EventsRepository) {}

  /**
   * Persists the event, then acknowledges. No processing happens in the request.
   * A duplicate eventId also gets 202, and the first payload stays as it was.
   */
  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  async receive(@Body() body: WebhookDto) {
    const { created } = await this.repo.ingest(body.eventId, body.type, body);
    return { eventId: body.eventId, status: 'accepted', duplicate: !created };
  }
}
