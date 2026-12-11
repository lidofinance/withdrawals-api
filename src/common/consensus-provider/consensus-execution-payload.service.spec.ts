import { Test, TestingModule } from '@nestjs/testing';
import { HttpException, HttpStatus } from '@nestjs/common';
import { ConsensusService as ConsensusProviderService } from '@lido-nestjs/consensus';
import { ConsensusExecutionPayloadService } from './consensus-execution-payload.service';
import { REF_SLOT_LOOKBACK_SLOTS, REPORT_ANCHOR_CACHE_DEPTH_SLOTS } from './consensus-provider.constants';
import { SpecService } from '../spec/spec.service';

const REF_SLOT = 200;
const HEAD_SLOT = 210;

const legacyBlock = (slot: number, blockHash: string) => ({
  data: {
    message: { slot: String(slot), body: { execution_payload: { block_number: '67890', block_hash: blockHash } } },
  },
});

const gloasBlock = (slot: number, parentBlockHash: string) => ({
  data: {
    message: {
      slot: String(slot),
      body: { signed_execution_payload_bid: { message: { parent_block_hash: parentBlockHash } } },
    },
  },
});

const notFound = () => new HttpException('Not found', HttpStatus.NOT_FOUND);
const unavailable = () => new HttpException('Unavailable', HttpStatus.SERVICE_UNAVAILABLE);

describe('ConsensusExecutionPayloadService', () => {
  let moduleRef: TestingModule;
  let service: ConsensusExecutionPayloadService;
  let getBlockV2: jest.Mock;
  let isGlamsterdamReleasedAtSlot: jest.Mock;

  beforeEach(async () => {
    getBlockV2 = jest.fn();
    isGlamsterdamReleasedAtSlot = jest.fn();

    moduleRef = await Test.createTestingModule({
      providers: [
        ConsensusExecutionPayloadService,
        { provide: ConsensusProviderService, useValue: { getBlockV2 } },
        { provide: SpecService, useValue: { isGlamsterdamReleasedAtSlot } },
      ],
    }).compile();

    service = moduleRef.get<ConsensusExecutionPayloadService>(ConsensusExecutionPayloadService);
  });

  afterEach(async () => {
    await moduleRef.close();
  });

  describe('before Glamsterdam', () => {
    beforeEach(() => isGlamsterdamReleasedAtSlot.mockReturnValue(false));

    it('anchors to the payload embedded in the ref slot block', async () => {
      getBlockV2.mockResolvedValue(legacyBlock(REF_SLOT, '0xref'));

      await expect(service.getReportAnchorBlockHash(REF_SLOT, HEAD_SLOT)).resolves.toBe('0xref');
      expect(getBlockV2).toHaveBeenCalledTimes(1);
      expect(getBlockV2).toHaveBeenCalledWith({ blockId: String(REF_SLOT) });
      expect(isGlamsterdamReleasedAtSlot).toHaveBeenCalledWith(REF_SLOT);
    });

    // The ref slot always exists but its block may be missing; the EL state at the ref slot is
    // then the one left by the last proposed block before it, which is what the oracle reports.
    it('anchors to the last block before the ref slot when the ref slot has no block', async () => {
      getBlockV2
        .mockRejectedValueOnce(notFound())
        .mockRejectedValueOnce(notFound())
        .mockResolvedValueOnce(legacyBlock(REF_SLOT - 2, '0xprev'));

      await expect(service.getReportAnchorBlockHash(REF_SLOT, HEAD_SLOT)).resolves.toBe('0xprev');
      expect(getBlockV2.mock.calls.map(([args]) => args.blockId)).toEqual(['200', '199', '198']);
    });

    it('gives up after an epoch of slots without blocks', async () => {
      getBlockV2.mockRejectedValue(notFound());
      const lowestSlot = REF_SLOT - REF_SLOT_LOOKBACK_SLOTS + 1;

      await expect(service.getReportAnchorBlockHash(REF_SLOT, HEAD_SLOT)).rejects.toThrow(
        `No block at or before slot ${REF_SLOT} down to slot ${lowestSlot}`,
      );
      expect(getBlockV2).toHaveBeenCalledTimes(REF_SLOT_LOOKBACK_SLOTS);
    });

    it('does not search below slot 0', async () => {
      getBlockV2.mockRejectedValue(notFound());

      await expect(service.getReportAnchorBlockHash(2, HEAD_SLOT)).rejects.toThrow(
        'No block at or before slot 2 down to slot 0',
      );
      expect(getBlockV2.mock.calls.map(([args]) => args.blockId)).toEqual(['2', '1', '0']);
    });

    it('propagates errors other than a missed slot', async () => {
      getBlockV2.mockRejectedValue(unavailable());

      await expect(service.getReportAnchorBlockHash(REF_SLOT, HEAD_SLOT)).rejects.toThrow('Unavailable');
      expect(getBlockV2).toHaveBeenCalledTimes(1);
    });

    it('fails when the ref slot block has no embedded payload', async () => {
      getBlockV2.mockResolvedValue({ data: { message: { slot: String(REF_SLOT), body: {} } } });

      await expect(service.getReportAnchorBlockHash(REF_SLOT, HEAD_SLOT)).rejects.toThrow(
        `Failed to get execution payload for block with slot ${REF_SLOT}`,
      );
    });
  });

  describe('after Glamsterdam', () => {
    beforeEach(() => isGlamsterdamReleasedAtSlot.mockReturnValue(true));

    // The ref slot payload is applied only when the next block builds on it, so the anchor is
    // the EL parent committed in that next block's bid, as the accounting oracle reads it.
    it('anchors to the bid parent of the first block after the ref slot', async () => {
      getBlockV2.mockResolvedValue(gloasBlock(REF_SLOT + 1, '0xparent'));

      await expect(service.getReportAnchorBlockHash(REF_SLOT, HEAD_SLOT)).resolves.toBe('0xparent');
      expect(getBlockV2).toHaveBeenCalledTimes(1);
      expect(getBlockV2).toHaveBeenCalledWith({ blockId: String(REF_SLOT + 1) });
    });

    it('skips missed slots after the ref slot', async () => {
      getBlockV2
        .mockRejectedValueOnce(notFound())
        .mockRejectedValueOnce(notFound())
        .mockResolvedValueOnce(gloasBlock(REF_SLOT + 3, '0xparent'));

      await expect(service.getReportAnchorBlockHash(REF_SLOT, HEAD_SLOT)).resolves.toBe('0xparent');
      expect(getBlockV2.mock.calls.map(([args]) => args.blockId)).toEqual(['201', '202', '203']);
    });

    it('fails when no block follows the ref slot up to the head', async () => {
      getBlockV2.mockRejectedValue(notFound());

      await expect(service.getReportAnchorBlockHash(REF_SLOT, REF_SLOT + 2)).rejects.toThrow(
        `No block after slot ${REF_SLOT} up to slot ${REF_SLOT + 2}`,
      );
      expect(getBlockV2).toHaveBeenCalledTimes(2);
    });

    it('does not query blocks when the head is still at the ref slot', async () => {
      await expect(service.getReportAnchorBlockHash(REF_SLOT, REF_SLOT)).rejects.toThrow('No block after slot');
      expect(getBlockV2).not.toHaveBeenCalled();
    });

    it('propagates errors other than a missed slot', async () => {
      getBlockV2.mockRejectedValue(unavailable());

      await expect(service.getReportAnchorBlockHash(REF_SLOT, HEAD_SLOT)).rejects.toThrow('Unavailable');
      expect(getBlockV2).toHaveBeenCalledTimes(1);
    });

    it('fails when the next block carries no execution payload bid', async () => {
      getBlockV2.mockResolvedValue(legacyBlock(REF_SLOT + 1, '0xembedded'));

      await expect(service.getReportAnchorBlockHash(REF_SLOT, HEAD_SLOT)).rejects.toThrow(
        `Block at slot ${REF_SLOT + 1} has no execution payload bid`,
      );
    });
  });

  describe('anchor cache', () => {
    const DEEP_HEAD = REF_SLOT + REPORT_ANCHOR_CACHE_DEPTH_SLOTS;

    describe('before Glamsterdam', () => {
      beforeEach(() => isGlamsterdamReleasedAtSlot.mockReturnValue(false));

      it('reuses the anchor once the head is deep enough past the ref slot', async () => {
        getBlockV2.mockRejectedValueOnce(notFound()).mockResolvedValueOnce(legacyBlock(REF_SLOT - 1, '0xprev'));

        await expect(service.getReportAnchorBlockHash(REF_SLOT, DEEP_HEAD)).resolves.toBe('0xprev');
        await expect(service.getReportAnchorBlockHash(REF_SLOT, DEEP_HEAD + 1)).resolves.toBe('0xprev');
        expect(getBlockV2).toHaveBeenCalledTimes(2);
      });

      // A late ref slot block can still be reorged out, or a lagging node may not have it yet;
      // that answer must not stick for the whole frame.
      it('looks the anchor up again while the ref slot is too close to the head', async () => {
        getBlockV2.mockResolvedValue(legacyBlock(REF_SLOT, '0xref'));

        await service.getReportAnchorBlockHash(REF_SLOT, DEEP_HEAD - 1);
        await service.getReportAnchorBlockHash(REF_SLOT, DEEP_HEAD - 1);
        expect(getBlockV2).toHaveBeenCalledTimes(2);

        await service.getReportAnchorBlockHash(REF_SLOT, DEEP_HEAD);
        await service.getReportAnchorBlockHash(REF_SLOT, DEEP_HEAD);
        expect(getBlockV2).toHaveBeenCalledTimes(3);
      });

      it('resolves a new anchor when the ref slot moves to the next frame', async () => {
        const nextRefSlot = REF_SLOT + 225;
        getBlockV2
          .mockResolvedValueOnce(legacyBlock(REF_SLOT, '0xref'))
          .mockResolvedValueOnce(legacyBlock(nextRefSlot, '0xnext'));

        await expect(service.getReportAnchorBlockHash(REF_SLOT, DEEP_HEAD)).resolves.toBe('0xref');
        await expect(
          service.getReportAnchorBlockHash(nextRefSlot, nextRefSlot + REPORT_ANCHOR_CACHE_DEPTH_SLOTS),
        ).resolves.toBe('0xnext');
      });
    });

    describe('after Glamsterdam', () => {
      beforeEach(() => isGlamsterdamReleasedAtSlot.mockReturnValue(true));

      // The anchor depends on which block first follows the ref slot, so the depth is counted
      // from that block, not from the ref slot.
      it('counts the depth from the first block after the ref slot', async () => {
        const childSlot = REF_SLOT + 2;
        getBlockV2.mockImplementation(async ({ blockId }) => {
          if (Number(blockId) < childSlot) throw notFound();
          return gloasBlock(childSlot, '0xparent');
        });

        await service.getReportAnchorBlockHash(REF_SLOT, childSlot + REPORT_ANCHOR_CACHE_DEPTH_SLOTS - 1);
        expect(getBlockV2).toHaveBeenCalledTimes(2);

        await service.getReportAnchorBlockHash(REF_SLOT, childSlot + REPORT_ANCHOR_CACHE_DEPTH_SLOTS);
        expect(getBlockV2).toHaveBeenCalledTimes(4);

        await expect(
          service.getReportAnchorBlockHash(REF_SLOT, childSlot + REPORT_ANCHOR_CACHE_DEPTH_SLOTS + 1),
        ).resolves.toBe('0xparent');
        expect(getBlockV2).toHaveBeenCalledTimes(4);
      });

      it('does not cache a failed lookup at the start of the frame', async () => {
        await expect(service.getReportAnchorBlockHash(REF_SLOT, REF_SLOT)).rejects.toThrow('No block after slot');

        getBlockV2.mockResolvedValue(gloasBlock(REF_SLOT + 1, '0xparent'));
        await expect(service.getReportAnchorBlockHash(REF_SLOT, HEAD_SLOT)).resolves.toBe('0xparent');
      });
    });
  });
});
