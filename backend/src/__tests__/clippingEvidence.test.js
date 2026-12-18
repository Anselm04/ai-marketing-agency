import { afterEach, describe, expect, jest, test } from '@jest/globals';
import clippingAgencyService, {
  MIN_VERIFIED_OBSERVATIONS,
  MIN_VERIFIED_VIEWS,
  verifiedPerformanceRows,
} from '../services/clippingAgencyService.js';

import store from '../utils/store.js';
import userVideoPublisherService from '../services/userVideoPublisherService.js';

describe('clipping optimisation evidence', () => {
  test('manual metrics are excluded from verified evidence', () => {
    const rows = [{
      views: 1000,
      clicks: 100,
      provenance: { kind: 'manual_user_entry', observedAt: '2026-10-21T00:00:00.000Z' },
    }];
    expect(verifiedPerformanceRows(rows)).toEqual([]);
  });

  test('does not optimize tiny or unverified samples', async () => {
    const result = await clippingAgencyService.optimize([
      { views: 10000, clicks: 1000, provenance: { kind: 'manual_user_entry', observedAt: '2026-10-21T00:00:00.000Z' } },
    ], { name: 'Campaign', budget: 100 });

    expect(result.status).toBe('insufficient_verified_data');
    expect(result.recommendations).toBeNull();
    expect(result.minimumVerifiedObservations).toBe(MIN_VERIFIED_OBSERVATIONS);
    expect(result.minimumVerifiedViews).toBe(MIN_VERIFIED_VIEWS);
  });
});

describe('clipping publication rights', () => {
  const clip = {
    id: 'clip-1',
    platforms: ['YouTube', 'youtube', 'Instagram'],
    mediaUrl: 'https://storage.example.com/clip.mp4',
  };
  const campaign = {
    id: 'campaign-1',
    owner: 'owner-1',
    kind: 'ai-clipping',
    status: 'running',
    autonomous: { enabled: true, humanApprovalRequiredBeforeFirstPublish: false },
    clipPlan: { clips: [clip] },
    rightsManifest: {
      confirmedOwnership: true,
      commercialUseAllowed: true,
      allowedPlatforms: ['YouTube', 'Instagram'],
    },
  };

  afterEach(() => jest.restoreAllMocks());

  function stubDispatchStore() {
    jest.spyOn(store, 'claimClippingDispatch').mockResolvedValue(true);
    jest.spyOn(store, 'settleClippingDispatch').mockResolvedValue(true);
  }

  test('dispatches each authorised platform only once and blocks destinations outside the rights manifest', async () => {
    jest.spyOn(store, 'getCampaignById').mockResolvedValue({
      ...campaign,
      rightsManifest: { ...campaign.rightsManifest, allowedPlatforms: ['YouTube'] },
    });
    stubDispatchStore();
    const publish = jest.spyOn(userVideoPublisherService, 'publish').mockResolvedValue({ success: true });

    const results = await clippingAgencyService.publishClip(campaign, clip);

    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ userId: 'owner-1', platformId: 'youtube' }));
    expect(results[1]).toMatchObject({ platform: 'instagram', success: false, blocked: true });
  });

  test.each([
    { status: 'paused' },
    { rightsManifest: { ...campaign.rightsManifest, expiresAt: '2020-01-01' } },
    { autonomous: { enabled: true, humanApprovalRequiredBeforeFirstPublish: true } },
  ])('checks for changed rights and approval before the next provider call', async (change) => {
    jest.spyOn(store, 'getCampaignById')
      .mockResolvedValueOnce(campaign)
      .mockResolvedValue({ ...campaign, ...change });
    stubDispatchStore();
    const publish = jest.spyOn(userVideoPublisherService, 'publish').mockResolvedValue({ success: true });

    const results = await clippingAgencyService.publishClip(campaign, clip, { automatic: true });

    expect(publish).toHaveBeenCalledTimes(1);
    expect(results[1]).toMatchObject({ platform: 'instagram', success: false, blocked: true });
  });

  test('concurrent sends and an ambiguous provider result retain one durable dispatch claim', async () => {
    const persisted = await store.createCampaign({
      ...campaign,
      id: 'dispatch-claim-campaign',
      clipPlan: { clips: [{ ...clip, platforms: ['YouTube'] }] },
    });
    try {
      const currentClip = persisted.clipPlan.clips[0];
      const publish = jest.spyOn(userVideoPublisherService, 'publish').mockResolvedValue({
        platform: 'youtube', success: false, blocked: false, error: 'Provider timed out',
      });

      await Promise.all([
        clippingAgencyService.publishClip(persisted, currentClip),
        clippingAgencyService.publishClip(persisted, currentClip),
      ]);
      const [retry] = await clippingAgencyService.publishClip(persisted, currentClip);

      expect(publish).toHaveBeenCalledTimes(1);
      expect(retry).toMatchObject({ success: false, reconciliationRequired: true });
      expect((await store.getCampaignById(persisted.id)).clippingDispatch['clip-1:youtube']).toMatchObject({ state: 'uncertain' });
    } finally {
      await store.deleteCampaign(persisted.id);
    }
  });

});
