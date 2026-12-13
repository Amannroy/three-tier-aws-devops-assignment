#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { ThreeTierStack } from '../lib/infra-stack';

const app = new cdk.App();

new ThreeTierStack(app, 'ThreeTierStack', {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: 'ap-south-1',
  },
});