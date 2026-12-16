import { Request, Response } from 'express';
import { metadataClient } from '../lib/metadata-client';

export class HealthController {
  async getHealth(req: Request, res: Response): Promise<void> {
    const isShallow = req.query.shallow === 'true';

    if (isShallow) {
      res.json({
        service: 'dbvault-daemon',
        status: 'healthy',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const dependencies: Record<string, { status: string; error?: string }> = {
      daemon: { status: 'healthy' },
      metadataStore: { status: 'unknown' },
    };

    let overallHealthy = true;

    try {
      const meta = await metadataClient.health();
      dependencies.metadataStore = { status: meta.status === 'healthy' ? 'healthy' : 'degraded' };
      if (meta.status !== 'healthy') overallHealthy = false;
    } catch (err: any) {
      dependencies.metadataStore = { status: 'unhealthy', error: err.message };
      overallHealthy = false;
    }

    res.status(overallHealthy ? 200 : 503).json({
      service: 'dbvault-daemon',
      status: overallHealthy ? 'healthy' : 'degraded',
      timestamp: new Date().toISOString(),
      dependencies,
      services: dependencies,
    });
  }
}

export const healthController = new HealthController();
