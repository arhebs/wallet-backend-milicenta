import { Module } from '@nestjs/common';
import { WalletMutationResolver } from './wallet-mutation.resolver.js';
import { WalletMutationService } from './wallet-mutation.service.js';
import { WalletOperationRepository } from './wallet-operation.repository.js';
import { AccountResolver, WalletResolver } from './wallet.resolver.js';
import { WalletService } from './wallet.service.js';
import { WalletRepository } from './wallet.repository.js';

@Module({
  providers: [
    WalletRepository,
    WalletOperationRepository,
    WalletService,
    WalletMutationService,
    WalletResolver,
    AccountResolver,
    WalletMutationResolver,
  ],
  exports: [WalletService, WalletRepository],
})
export class WalletModule {}
