import { Module } from '@nestjs/common';
import { DatabaseModule } from './db/database.module';
import { EventsController } from './events/events.controller';
import { WebhooksController } from './webhooks/webhooks.controller';

@Module({
  imports: [DatabaseModule],
  controllers: [WebhooksController, EventsController],
})
export class AppModule {}
