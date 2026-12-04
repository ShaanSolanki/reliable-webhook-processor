import { Module, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { config } from '../config';
import { DatabaseModule } from '../db/database.module';
import { EventsRepository } from '../db/events.repository';
import { Processor } from './processor';

@Module({
  imports: [DatabaseModule],
  providers: [
    {
      provide: Processor,
      inject: [EventsRepository],
      useFactory: (repo: EventsRepository) =>
        new Processor(repo, {
          workerId: config.workerId,
          concurrency: config.workerConcurrency,
          pollIntervalMs: config.pollIntervalMs,
          heartbeatMs: config.heartbeatMs,
          backoffBaseMs: config.backoffBaseMs,
          backoffMaxMs: config.backoffMaxMs,
        }),
    },
  ],
})
export class WorkerModule implements OnApplicationBootstrap, OnApplicationShutdown {
  constructor(private readonly processor: Processor) {}

  onApplicationBootstrap(): void {
    this.processor.start();
  }

  /** On SIGTERM (docker stop) finish in-flight events before exiting. docker kill skips this. */
  async onApplicationShutdown(): Promise<void> {
    await this.processor.stop();
  }
}
