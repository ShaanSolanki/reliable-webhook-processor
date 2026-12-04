import { IsNotEmpty, IsObject, IsString, MaxLength } from 'class-validator';

export class WebhookDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  eventId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  type!: string;

  @IsObject()
  data!: Record<string, unknown>;
}
