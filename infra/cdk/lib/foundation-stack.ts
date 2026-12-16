import * as cdk from "aws-cdk-lib";
import * as ecr from "aws-cdk-lib/aws-ecr";
import * as budgets from "aws-cdk-lib/aws-budgets";
import type { Construct } from "constructs";

export interface FoundationStackProps extends cdk.StackProps {
  prefix: string;
  alertEmail?: string;
  monthlyBudgetUsd: number;
}

/**
 * Things that must exist before the platform: somewhere to push images, and a
 * budget alert so a forgotten deployment can't quietly cost money.
 */
export class FoundationStack extends cdk.Stack {
  readonly apiRepository: ecr.Repository;
  readonly workerRepository: ecr.Repository;

  constructor(scope: Construct, id: string, props: FoundationStackProps) {
    super(scope, id, props);

    const repo = (name: string) =>
      new ecr.Repository(this, `${name}Repository`, {
        repositoryName: `${props.prefix}-${name}`,
        // Git SHA tags never change meaning, so make tags immutable.
        imageTagMutability: ecr.TagMutability.IMMUTABLE,
        imageScanOnPush: true,
        lifecycleRules: [{ maxImageCount: 10, description: "Keep the 10 most recent images" }],
        // `cdk destroy` removes the repository and its images.
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        emptyOnDelete: true,
      });

    this.apiRepository = repo("api");
    this.workerRepository = repo("worker");

    if (props.alertEmail) {
      new budgets.CfnBudget(this, "MonthlyBudget", {
        budget: {
          budgetName: `${props.prefix}-monthly`,
          budgetType: "COST",
          timeUnit: "MONTHLY",
          budgetLimit: { amount: props.monthlyBudgetUsd, unit: "USD" },
        },
        notificationsWithSubscribers: [
          {
            notification: { notificationType: "ACTUAL", comparisonOperator: "GREATER_THAN", threshold: 50, thresholdType: "PERCENTAGE" },
            subscribers: [{ subscriptionType: "EMAIL", address: props.alertEmail }],
          },
          {
            notification: { notificationType: "FORECASTED", comparisonOperator: "GREATER_THAN", threshold: 100, thresholdType: "PERCENTAGE" },
            subscribers: [{ subscriptionType: "EMAIL", address: props.alertEmail }],
          },
        ],
      });
    } else {
      cdk.Annotations.of(this).addWarning("No -c alertEmail=... given: the budget alert was not created.");
    }

    new cdk.CfnOutput(this, "ApiRepositoryUri", { value: this.apiRepository.repositoryUri });
    new cdk.CfnOutput(this, "WorkerRepositoryUri", { value: this.workerRepository.repositoryUri });
  }
}
