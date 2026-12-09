import { Injectable, NestMiddleware } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import { INSTANCE_ID } from './instance-id.js';

/**
 * Stamps every HTTP response with the identifier of the replica that served
 * it. Applied to all routes, including `/health` and `/graphql`, so a load
 * balancer check can observe which replica answered without parsing a body.
 */
@Injectable()
export class InstanceIdMiddleware implements NestMiddleware {
  use(_req: Request, res: Response, next: NextFunction): void {
    res.setHeader('X-Instance-Id', INSTANCE_ID);
    next();
  }
}
