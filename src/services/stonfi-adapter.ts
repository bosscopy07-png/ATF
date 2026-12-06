import { StonApiClient } from '@ston-fi/api';
import { dexFactory } from '@ston-fi/sdk';
import { TonClient, Address } from '@ton/ton';
import axios from 'axios';
import { config } from '../config';
import { classifyStonfiError, StonfiQuoteError } from './stonfi-errors';

export interface SwapQuote {
  offerAddress: string;
  askAddress: string;
  offerUnits: string;
  askUnits: string;
  minAskUnits: string;
  feeUnits: string;
  slippageTolerance: string;
  routerAddress: string;
  ptonMasterAddress: string;
  route: string;
  expiresAt: Date;
  /** Router version reported by the simulation (additive; ATF builder ignores these). */
  routerMajorVersion?: number;
  routerMinorVersion?: number;
  routerType?: string;
}

export interface SwapTxParams {
  to: string;           // ← CHANGED: string, not Address object
  value: bigint;
  body: any;            // Cell from STON.fi SDK
  gasTon: string;
}

const NATIVE_API_ADDRESS: string = 'EQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAM9c';
const PTON_MASTER_ADDRESS: string = 'EQCM3B12QK1e4yZSf8GtBRT0aLMNyEsCtD_WgIhfw2JTP_0';

function normalizeAsset(address: string): string {
  return address.trim();
}

function isNativeGram(address: string): boolean {
  const n = normalizeAsset(address).toLowerCase();
  return (
    n === 'gram' ||
    n === 'ton' ||
    n === 'native' ||
    n === 'native-gram' ||
    n === 'native-ton' ||
    n === NATIVE_API_ADDRESS.toLowerCase()
  );
}

function toApiAssetAddress(address: string): string {
  return isNativeGram(address) ? NATIVE_API_ADDRESS : normalizeAsset(address);
}

/** Safely extract address string from STON.fi SDK response */
function extractAddress(raw: any): string {
  if (typeof raw === 'string') return raw;
  if (raw instanceof Address) return raw.toString();
  if (raw?.toString && typeof raw.toString === 'function') {
    const s = raw.toString();
    if (s !== '[object Object]') return s;
  }
  if (raw?.address) return String(raw.address);
  throw new Error(`Cannot extract address from: ${JSON.stringify(raw)}`);
}

export class STONFiAdapter {
  private readonly apiClient: StonApiClient;
  private readonly tonClient: TonClient;

  constructor() {
    this.apiClient = new StonApiClient({ baseURL: config.stonfiApiUrl });
    this.tonClient = new TonClient({
      endpoint: config.tonRpcUrl,
      apiKey: config.tonApiKey,
    });
  }

  async getQuote(
    offerAddress: string,
    askAddress: string,
    offerUnits: string,
    slippageTolerance: string = '0.01',
    opts: { routerAddress?: string } = {}
  ): Promise<SwapQuote> {
    const offer = normalizeAsset(offerAddress);
    const ask = normalizeAsset(askAddress);

    if (!offerUnits || !/^\d+$/.test(offerUnits)) {
      throw new Error(`Invalid swap amount: ${offerUnits}`);
    }
    if (BigInt(offerUnits) <= 0n) {
      throw new Error('Swap amount must be greater than zero');
    }

    const slippage = Number(slippageTolerance);
    if (!Number.isFinite(slippage) || slippage < 0 || slippage >= 1) {
      throw new Error(`Invalid slippage tolerance: ${slippageTolerance}`);
    }

    if (isNativeGram(offer) && isNativeGram(ask)) {
      throw new Error('Cannot swap GRAM to GRAM');
    }

    const apiOfferAddress = toApiAssetAddress(offer);
    const apiAskAddress = toApiAssetAddress(ask);

    try {
      const result = await this.apiClient.simulateSwap({
        offerAddress: apiOfferAddress,
        askAddress: apiAskAddress,
        offerUnits,
        slippageTolerance,
        ...(opts.routerAddress ? { routerAddress: opts.routerAddress } : {}),
      }) as any;

      if (!result) throw new Error('STON.fi returned an empty simulation response');

      const routerAddress: string = result.routerAddress || result.router_address || '';
      if (!routerAddress) throw new Error('STON.fi simulation did not return a router address');

      const ptonMasterAddress: string =
        result.router?.ptonMasterAddress ||
        result.ptonMasterAddress ||
        result.pton_master_address ||
        '';

      const returnedOfferUnits = String(result.offerUnits ?? result.offer_units ?? offerUnits);
      const askUnits = String(result.askUnits ?? result.ask_units ?? '');
      const minAskUnits = String(result.minAskUnits ?? result.min_ask_units ?? '');
      const feeUnits = String(result.feeUnits ?? result.fee_units ?? '0');

      if (!askUnits) throw new Error('STON.fi simulation did not return askUnits');
      if (!minAskUnits) throw new Error('STON.fi simulation did not return minAskUnits');

      return {
        offerAddress: apiOfferAddress,
        askAddress: apiAskAddress,
        offerUnits: returnedOfferUnits,
        askUnits,
        minAskUnits,
        feeUnits,
        slippageTolerance,
        routerAddress,
        ptonMasterAddress,
        route: result.route || routerAddress,
        expiresAt: new Date(Date.now() + 30_000),
        routerMajorVersion: Number(result.router?.majorVersion ?? result.router?.major_version) || undefined,
        routerMinorVersion:
          result.router?.minorVersion ?? result.router?.minor_version ?? undefined,
        routerType: result.router?.routerType ?? result.router?.router_type ?? undefined,
      };
    } catch (error: any) {
      const status = error?.response?.status ?? error?.status;
      const responseData = error?.response?.data ?? error?.data;
      let apiMessage = '';

      if (typeof responseData === 'string') {
        apiMessage = responseData;
      } else if (responseData && typeof responseData === 'object') {
        apiMessage =
          responseData.message ||
          responseData.error ||
          responseData.detail ||
          responseData.reason ||
          JSON.stringify(responseData);
      }
      if (!apiMessage) apiMessage = error?.message || 'Unknown STON.fi error';

      console.error(
        `[STON.fi] getQuote failed | status=${status} | pair=${apiOfferAddress}->${apiAskAddress} | amount=${offerUnits} | response=`,
        responseData || error?.message
      );

      const kind = classifyStonfiError({
        status,
        message: apiMessage,
        offerIsNative: isNativeGram(offer),
        askIsNative: isNativeGram(ask),
      });

      // 1010 from the simulator is per-router and unconfirmed. Before anyone
      // concludes "no liquidity", ask STON.fi's pool API (official endpoint).
      if (kind === 'pool_not_found' && !opts.routerAddress) {
        const pool = await this.findPool(apiOfferAddress, apiAskAddress);
        if (pool === 'none') {
          throw new StonfiQuoteError(
            `STON.fi has no pool for ${apiOfferAddress} -> ${apiAskAddress} (confirmed via pool lookup). API: ${apiMessage}`,
            'pool_not_found', status, true);
        }
        if (pool && pool !== 'unknown') {
          // A pool exists: pin the simulation to the router that owns it.
          console.warn(`[STON.fi] simulate failed but pool exists on router ${pool.routerAddress}; retrying pinned to it`);
          return this.getQuote(offerAddress, askAddress, offerUnits, slippageTolerance, { routerAddress: pool.routerAddress });
        }
      }

      throw new StonfiQuoteError(
        `STON.fi quote failed (${kind}${status ? `, HTTP ${status}` : ''}). ` +
          `Pair: ${apiOfferAddress} -> ${apiAskAddress}. Amount: ${offerUnits}. API: ${apiMessage}`,
        kind, status, false);
    }
  }

  /**
   * Independent pool lookup via STON.fi's documented
   * GET /v1/pools/by_market/{asset0}/{asset1}. Native TON is looked up under
   * every pTON master the API lists as a router, since pools are keyed by the
   * router's pTON, not by the zero address.
   */
  private async findPool(
    a: string, b: string
  ): Promise<'none' | 'unknown' | { routerAddress: string; poolAddress: string }> {
    const root = String(config.stonfiApiUrl || 'https://api.ston.fi').trim().replace(/\/+$/, '').replace(/\/v1$/i, '');
    const get = async (path: string) =>
      (await axios.get(`${root}${path}`, { timeout: 10_000, headers: { Accept: 'application/json' } })).data;
    try {
      const routers: any[] = ((await get('/v1/routers')) as any)?.router_list ?? [];
      const nativeAssets = new Set<string>();
      for (const r of routers) {
        const p = r.pton_master_address ?? r.ptonMasterAddress;
        if (p) nativeAssets.add(String(p));
      }
      const candidatesA = isNativeGram(a) ? [...nativeAssets] : [a];
      const candidatesB = isNativeGram(b) ? [...nativeAssets] : [b];
      if (!candidatesA.length || !candidatesB.length) return 'unknown';
      let sawDefinitiveEmpty = false;
      for (const x of candidatesA) for (const y of candidatesB) {
        try {
          const pools: any[] = ((await get(`/v1/pools/by_market/${encodeURIComponent(x)}/${encodeURIComponent(y)}`)) as any)?.pool_list ?? [];
          const live = pools.find((p) => !p.deprecated && p.router_address && p.address);
          if (live) return { routerAddress: String(live.router_address), poolAddress: String(live.address) };
          sawDefinitiveEmpty = true;
        } catch (e: any) {
          if (e?.response?.status !== 404) return 'unknown';
          sawDefinitiveEmpty = true;
        }
      }
      return sawDefinitiveEmpty ? 'none' : 'unknown';
    } catch {
      return 'unknown'; // lookup itself failed: not evidence either way
    }
  }

  /** Router config exactly as STON.fi reports it for the quoted router. */
  private async resolveRouterInfo(quote: SwapQuote): Promise<any> {
    let major = quote.routerMajorVersion;
    let minor: any = quote.routerMinorVersion;
    let type = quote.routerType;
    let pton = quote.ptonMasterAddress;

    if (!major || minor === undefined || !type || !pton) {
      const info: any = await (this.apiClient as any).getRouter?.(quote.routerAddress).catch(() => undefined);
      major = major ?? (Number(info?.majorVersion ?? info?.major_version) || undefined);
      minor = minor ?? info?.minorVersion ?? info?.minor_version;
      type = type ?? info?.routerType ?? info?.router_type;
      pton = pton || info?.ptonMasterAddress || info?.pton_master_address;
    }
    if (!major || minor === undefined || !type || !pton) {
      // Never guess a version: a wrong class is rejected by the SDK / on-chain.
      throw new StonfiQuoteError(
        `Router ${quote.routerAddress} did not report version/type/pTON; refusing to guess.`,
        'unsupported_router');
    }
    return {
      address: quote.routerAddress,
      ptonMasterAddress: pton,
      majorVersion: major,
      minorVersion: Number(minor),
      routerType: type,
    };
  }

  async buildSwapTransaction(
    userWalletAddress: string,
    quote: SwapQuote,
    offerAddress: string,
    askAddress: string
  ): Promise<SwapTxParams> {
    const offer = normalizeAsset(offerAddress);
    const ask = normalizeAsset(askAddress);

    if (!userWalletAddress) throw new Error('User wallet address is required');
    if (!quote.routerAddress) throw new Error('Swap quote is missing router address');

    const ptonMasterAddress: string = quote.ptonMasterAddress || PTON_MASTER_ADDRESS;

    const routerInfo = {
      address: quote.routerAddress,
      ptonMasterAddress,
      majorVersion: 2,
      minorVersion: 1,
      routerType: 'ConstantProduct' as const,
    };

    const dexContracts = dexFactory(routerInfo);
    const router = this.tonClient.open(dexContracts.Router.create(routerInfo.address));

    const nativeOffer = isNativeGram(offer);
    const nativeAsk = isNativeGram(ask);

    if (nativeOffer && nativeAsk) throw new Error('Cannot build GRAM to GRAM swap');

    const sharedParams = {
      userWalletAddress,
      offerAmount: quote.offerUnits,
      minAskAmount: quote.minAskUnits,
    };

    let rawParams: any;

    if (nativeOffer && !nativeAsk) {
      const proxyTon = dexContracts.pTON.create(ptonMasterAddress);
      rawParams = await router.getSwapTonToJettonTxParams({
        ...sharedParams,
        proxyTon,
        askJettonAddress: ask,
      });
    } else if (!nativeOffer && nativeAsk) {
      const proxyTon = dexContracts.pTON.create(ptonMasterAddress);
      rawParams = await router.getSwapJettonToTonTxParams({
        ...sharedParams,
        proxyTon,
        offerJettonAddress: offer,
      });
    } else {
      rawParams = await router.getSwapJettonToJettonTxParams({
        ...sharedParams,
        offerJettonAddress: offer,
        askJettonAddress: ask,
      });
    }

    if (!rawParams || !rawParams.to || rawParams.value === undefined || !rawParams.body) {
      throw new Error('STON.fi failed to build the swap transaction');
    }

    const valueNano = BigInt(rawParams.value.toString());
    const whole = valueNano / 1_000_000_000n;
    const remainder = valueNano % 1_000_000_000n;
    const gasTon = `${whole}.${remainder.toString().padStart(9, '0')}`;

    return {
      to: extractAddress(rawParams.to),   // ← safe string extraction
      value: valueNano,
      body: rawParams.body,
      gasTon,
    };
  }

  /**
   * Version-aware builder for the multi-token flow. STON.fi may route a pair
   * through a v1 or v2.x router; building with the wrong class is rejected by
   * the SDK ("instance v2.1 Router with a v1 address"). The simulation tells
   * us which router it chose, so use exactly that. When the simulation gave
   * no version, behaviour is identical to buildSwapTransaction (v2.1).
   *
   * The ATF builder above is intentionally untouched.
   */
  async buildRoutedSwapTransaction(
    userWalletAddress: string,
    quote: SwapQuote,
    offerAddress: string,
    askAddress: string
  ): Promise<SwapTxParams> {
    const offer = normalizeAsset(offerAddress);
    const ask = normalizeAsset(askAddress);

    if (!userWalletAddress) throw new Error('User wallet address is required');
    if (!quote.routerAddress) throw new Error('Swap quote is missing router address');

    const routerInfo: any = await this.resolveRouterInfo(quote);
    const ptonMasterAddress: string = routerInfo.ptonMasterAddress;

    const dexContracts: any = dexFactory(routerInfo);
    const router = this.tonClient.open(dexContracts.Router.create(routerInfo.address));

    const nativeOffer = isNativeGram(offer);
    const nativeAsk = isNativeGram(ask);
    if (nativeOffer && nativeAsk) throw new Error('Cannot build GRAM to GRAM swap');

    const sharedParams = {
      userWalletAddress,
      offerAmount: quote.offerUnits,
      minAskAmount: quote.minAskUnits,
    };

    let rawParams: any;
    if (nativeOffer && !nativeAsk) {
      const proxyTon = dexContracts.pTON.create(ptonMasterAddress);
      rawParams = await router.getSwapTonToJettonTxParams({
        ...sharedParams, proxyTon, askJettonAddress: ask,
      });
    } else if (!nativeOffer && nativeAsk) {
      const proxyTon = dexContracts.pTON.create(ptonMasterAddress);
      rawParams = await router.getSwapJettonToTonTxParams({
        ...sharedParams, proxyTon, offerJettonAddress: offer,
      });
    } else {
      rawParams = await router.getSwapJettonToJettonTxParams({
        ...sharedParams, offerJettonAddress: offer, askJettonAddress: ask,
      });
    }

    if (!rawParams || !rawParams.to || rawParams.value === undefined || !rawParams.body) {
      throw new Error('Failed to build the swap transaction');
    }

    const valueNano = BigInt(rawParams.value.toString());
    const whole = valueNano / 1_000_000_000n;
    const remainder = valueNano % 1_000_000_000n;
    return {
      to: extractAddress(rawParams.to),
      value: valueNano,
      body: rawParams.body,
      gasTon: `${whole}.${remainder.toString().padStart(9, '0')}`,
    };
  }

  async getSwapStatus(routerAddress: string, ownerAddress: string, queryId: string): Promise<any> {
    if (!routerAddress) throw new Error('Router address is required');
    if (!ownerAddress) throw new Error('Owner address is required');
    if (!queryId) throw new Error('Query ID is required');

    return this.apiClient.getSwapStatus({ routerAddress, ownerAddress, queryId });
  }
  }


          
