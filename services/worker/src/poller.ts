import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  type Message,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import { parseJobMessage, type Logger } from "@fpp/shared";
import { processJob, type Outcome, type ProcessorDeps } from "./processor.js";

export class Poller {
  private stopping = false;
  private readonly abort = new AbortController();

  constructor(
    private readonly deps: ProcessorDeps & { sqs: SQSClient; logger: Logger },
  ) {}

  stop() {
    this.stopping = true;
    this.abort.abort(); // interrupt the 20s long poll
  }

  async run(): Promise<void> {
    const { config, sqs, logger } = this.deps;
    logger.info({ queueUrl: config.queueUrl, concurrency: config.concurrency }, "worker polling");

    while (!this.stopping) {
      let messages: Message[] = [];
      try {
        const out = await sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: config.queueUrl,
            MaxNumberOfMessages: Math.min(config.concurrency, 10),
            WaitTimeSeconds: 20, // long polling: cheap and responsive
            MessageSystemAttributeNames: ["ApproximateReceiveCount"],
          }),
          { abortSignal: this.abort.signal },
        );
        messages = out.Messages ?? [];
      } catch (err) {
        if (this.stopping) break;
        logger.error({ err }, "receive failed, backing off");
        await sleep(5000);
        continue;
      }
      // Finish the whole batch even if SIGTERM arrives meanwhile.
      await Promise.all(messages.map((m) => this.handle(m)));
    }
    logger.info("worker stopped");
  }

  private async handle(message: Message): Promise<void> {
    const { config, sqs, logger } = this.deps;
    const receiveCount = Number(message.Attributes?.ApproximateReceiveCount ?? "1");
    let outcome: Outcome;
    let log = logger.child({ messageId: message.MessageId, receiveCount });

    try {
      const job = parseJobMessage(message.Body);
      log = log.child({ jobId: job.jobId });
      outcome = await processJob(this.deps, job, receiveCount, log);
    } catch (err) {
      // Malformed message or an infrastructure error (DynamoDB/S3 unavailable).
      log.error({ err }, "message handling error");
      outcome = receiveCount >= config.maxReceives ? "dead-letter" : "retry";
    }

    try {
      if (outcome === "ack") {
        await sqs.send(new DeleteMessageCommand({ QueueUrl: config.queueUrl, ReceiptHandle: message.ReceiptHandle }));
      } else {
        // Exponential backoff: 10s, 20s, ... For the final attempt use 0 so SQS
        // moves the message to the DLQ on its next receive instead of after the
        // full visibility timeout.
        const delay = outcome === "dead-letter" ? 0 : config.retryBackoffSeconds * 2 ** (receiveCount - 1);
        await sqs.send(
          new ChangeMessageVisibilityCommand({
            QueueUrl: config.queueUrl,
            ReceiptHandle: message.ReceiptHandle,
            VisibilityTimeout: Math.min(delay, 900),
          }),
        );
        log.info({ outcome, visibleAgainInSeconds: delay }, "message released");
      }
    } catch (err) {
      log.error({ err, outcome }, "could not settle message; it will reappear after the visibility timeout");
    }
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
