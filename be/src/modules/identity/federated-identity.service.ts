import { Injectable } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { type ClientSession, type Model, Types } from 'mongoose';
import { mapDuplicate } from './identity.errors';

export interface FederatedIdentity {
  userId: Types.ObjectId;
  provider: string;
  providerId: string;
  email?: string;
  emailVerified: boolean;
  createdAt: Date;
  lastLoginAt?: Date;
}

/**
 * External identities (global collection, B2.2). Lookup/link strictly by `provider + providerId`;
 * never by email — auto-linking on email is forbidden (INV-22).
 */
@Injectable()
export class FederatedIdentityService {
  constructor(
    @InjectModel('FederatedIdentity') private readonly identities: Model<FederatedIdentity>,
  ) {}

  findByProvider(provider: string, providerId: string): Promise<FederatedIdentity | null> {
    return this.identities.findOne({ provider, providerId }).lean<FederatedIdentity>().exec();
  }

  /** Whether the user has an identity of `provider` (DEBT-622: the Google re-auth button). */
  async existsForUser(userId: string, provider: string): Promise<boolean> {
    if (!Types.ObjectId.isValid(userId)) return false;
    return !!(await this.identities
      .exists({ userId: new Types.ObjectId(userId), provider })
      .exec());
  }

  /** Stamp a successful federated login on the identity (B5.2). */
  async touchLastLogin(provider: string, providerId: string, at = new Date()): Promise<void> {
    await this.identities.updateOne({ provider, providerId }, { $set: { lastLoginAt: at } }).exec();
  }

  /**
   * Link an external identity to an existing user. Duplicate provider+providerId → DuplicateError.
   * `session`: inside the caller's transaction (federated provisioning, DEBT-182).
   */
  async link(
    input: {
      userId: string;
      provider: string;
      providerId: string;
      email?: string;
      emailVerified?: boolean;
    },
    session?: ClientSession,
  ): Promise<FederatedIdentity> {
    const [doc] = await mapDuplicate('FederatedIdentity', () =>
      this.identities.create([{ ...input, userId: new Types.ObjectId(input.userId) }], {
        session,
      }),
    );
    return doc.toObject();
  }
}
