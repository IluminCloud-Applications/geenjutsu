import {
  ProxySellerBalance,
  ProxySellerPackage,
  ProxySellerResidentItem,
  ProxySellerIspItem,
} from '../../types/integration';

export class ProxySellerService {
  // A API v1 do Proxy-Seller é a versão estável e liberada pelo Cloudflare WAF
  private static BASE_URL = 'https://proxy-seller.com/personal/api/v1';

  // Cache de países conhecidos para agilizar cálculo de ordens sem requisição extra
  private static COUNTRY_MAP: Record<string, number> = {
    USA: 3758,
    US: 3758,
    BRA: 5236,
    BR: 5236,
    CAN: 6272,
    CA: 6272,
    GBR: 7738,
    GB: 7738,
    UK: 7738,
    DEU: 9767,
    DE: 9767,
    FRA: 6269,
    FR: 6269,
    ESP: 8702,
    ES: 8702,
    PRT: 8702, // Fallback se Portugal não listado ou id similar
    ITA: 15701,
    IT: 15701,
    NLD: 4480,
    NL: 4480,
    POL: 4479,
    PL: 4479,
    ROU: 6271,
    RO: 6271,
    SGP: 10257,
    SG: 10257,
    JPN: 7953,
    JP: 7953,
    IND: 15266,
    IN: 15266,
    KOR: 8659,
    KR: 8659,
    TUR: 7952,
    TR: 7952,
    UKR: 7894,
    UA: 7894,
    AUT: 6963,
    AT: 6963,
    CZE: 33779,
    CZ: 33779,
    HKG: 11674,
    HK: 11674,
    ISR: 7954,
    IL: 7954,
    LVA: 5389,
    LV: 5389,
    THA: 12245,
    TH: 12245,
    TWN: 8658,
    TW: 8658,
  };

  // Mapeamento de planos residenciais conhecidos da Proxy Seller
  private static TARIF_MAP: Record<string, number> = {
    '1': 9866,
    '1-gb': 9866,
    'pay-as-go': 9866,
    '3': 11403,
    '3-gb': 11403,
    '10': 11404,
    '10-gb': 11404,
    '25': 9982,
    '25-gb': 9982,
    '50': 6938,
    '50-gb': 6938,
    '100': 6937,
    '100-gb': 6937,
    '200': 11407,
    '300': 6936,
    '500': 11405,
    '750': 11406,
    '1000': 6935,
  };

  private static formatErrorMessage(errorObj: any): string {
    if (!errorObj) return 'Erro desconhecido na API do Proxy Seller';
    if (typeof errorObj === 'string') return errorObj;

    const msg = errorObj.message || errorObj.error || '';
    if (msg.includes('IP not allowed')) {
      return 'Seu endereço IP não está autorizado no Proxy Seller. Adicione seu IP à lista de permissões (Whitelist) nas configurações da API do Proxy Seller.';
    }
    if (msg.includes('Error api key') || msg.includes('Wrong api key')) {
      return 'Chave de API inválida. Verifique sua chave no painel do Proxy Seller.';
    }
    if (msg.includes('Request limit reached')) {
      return 'Limite de requisições excedido. Aguarde alguns instantes.';
    }
    return msg || 'Falha na comunicação com a API do Proxy Seller';
  }

  /**
   * Executa requisição HTTP segura tratando erros de Cloudflare / HTML
   */
  private static async requestJson(url: string, options: RequestInit = {}): Promise<any> {
    const headers = {
      'Accept': 'application/json',
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36',
      ...options.headers,
    };

    const res = await fetch(url, {
      ...options,
      headers,
    });

    const text = await res.text();
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      if (!res.ok) {
        if (res.status === 403) {
          throw new Error('Acesso bloqueado pelo Proxy Seller (Cloudflare 403). Adicione seu IP na whitelist do Proxy Seller.');
        }
        throw new Error(`Servidor Proxy Seller retornou status HTTP ${res.status}`);
      }
      throw new Error('Resposta inesperada da API do Proxy Seller (não é JSON).');
    }

    return json;
  }

  /**
   * Converte paymentMethod textual para o ID aceito pela API da Proxy-Seller:
   * 1 = Saldo Interno (Balance)
   * 43 = Cartão Assinado Salvo (Subscribed Card)
   */
  private static resolvePaymentId(paymentId?: string | number): number {
    if (paymentId === 'paddle_subscription' || paymentId === 43 || paymentId === '43') {
      return 43;
    }
    if (typeof paymentId === 'number' && !isNaN(paymentId) && paymentId > 0) {
      return paymentId;
    }
    return 1;
  }

  /**
   * Converte o código de país (alpha3 ou alpha2) para o countryId numérico exigido pela API
   */
  private static async resolveCountryId(apiKey: string, countryIdOrCode: string | number): Promise<number> {
    if (typeof countryIdOrCode === 'number' && !isNaN(countryIdOrCode)) {
      return countryIdOrCode;
    }

    const codeUpper = String(countryIdOrCode || '').toUpperCase().trim();
    if (this.COUNTRY_MAP[codeUpper]) {
      return this.COUNTRY_MAP[codeUpper];
    }

    // Se for um número em formato string
    const parsedNum = parseInt(codeUpper, 10);
    if (!isNaN(parsedNum) && parsedNum > 0) {
      return parsedNum;
    }

    // Busca da lista de referência se não estiver no mapa estático
    try {
      const ref = await this.getReferenceList(apiKey, 'isp');
      const found = ref.countries?.find(
        c => String(c.code).toUpperCase() === codeUpper || String(c.name).toUpperCase() === codeUpper
      );
      if (found && typeof found.id === 'number') {
        this.COUNTRY_MAP[codeUpper] = found.id;
        return found.id;
      }
    } catch {}

    // Fallback padrão: USA (3758)
    return 3758;
  }

  /**
   * Converte identificador de tarif residencial em tarifId numérico
   */
  private static resolveTarifId(tarifId?: string | number): number {
    if (typeof tarifId === 'number' && !isNaN(tarifId)) {
      return tarifId;
    }
    const key = String(tarifId || '1').toLowerCase().trim();
    if (this.TARIF_MAP[key]) {
      return this.TARIF_MAP[key];
    }
    const num = parseInt(key, 10);
    return !isNaN(num) && num > 0 ? num : 9866; // 9866 = 1 GB
  }

  static async testConnection(apiKey: string): Promise<{ success: boolean; balance?: number; error?: string }> {
    try {
      const trimmedKey = apiKey.trim();
      if (!trimmedKey) {
        return { success: false, error: 'Chave de API não informada' };
      }

      const json = await this.requestJson(`${this.BASE_URL}/${trimmedKey}/balance/get`, {
        method: 'GET',
        signal: AbortSignal.timeout(12000),
      });

      if (json.status === 'success' && json.data) {
        const balance = typeof json.data.summ === 'number' ? json.data.summ : Number(json.data.summ || 0);
        return { success: true, balance };
      }

      const firstErr = json.errors?.[0];
      return { success: false, error: this.formatErrorMessage(firstErr) };
    } catch (err: any) {
      console.error('[ProxySellerService] testConnection error:', err);
      return {
        success: false,
        error: err.name === 'TimeoutError'
          ? 'Tempo de conexão esgotado (Timeout)'
          : (err.message || 'Falha ao conectar com Proxy Seller'),
      };
    }
  }

  static async getBalance(apiKey: string): Promise<{ success: boolean; data?: ProxySellerBalance; error?: string }> {
    try {
      const trimmedKey = apiKey.trim();
      const json = await this.requestJson(`${this.BASE_URL}/${trimmedKey}/balance/get`, {
        method: 'GET',
        signal: AbortSignal.timeout(10000),
      });

      if (json.status === 'success' && json.data) {
        return {
          success: true,
          data: {
            summ: Number(json.data.summ || 0),
            currency: json.data.currency || 'USD',
          },
        };
      }

      return { success: false, error: this.formatErrorMessage(json.errors?.[0]) };
    } catch (err: any) {
      return { success: false, error: err.message || 'Erro ao buscar saldo' };
    }
  }

  static async getResidentialInfo(apiKey: string): Promise<{
    success: boolean;
    package?: ProxySellerPackage;
    lists?: ProxySellerResidentItem[];
    error?: string;
  }> {
    try {
      const trimmedKey = apiKey.trim();

      // 1. Buscar pacote residencial ativo via endpoint oficial 'resident/package'
      let pkg: ProxySellerPackage | undefined = undefined;
      try {
        const pkgJson = await this.requestJson(`${this.BASE_URL}/${trimmedKey}/resident/package`, {
          method: 'GET',
          signal: AbortSignal.timeout(10000),
        });

        if (pkgJson.status === 'success' && pkgJson.data) {
          const toGb = (val: any) => {
            const n = Number(val || 0);
            return n > 100000 ? Number((n / (1024 ** 3)).toFixed(2)) : n;
          };

          pkg = {
            remainingTrafficGb: toGb(pkgJson.data.traffic_left ?? pkgJson.data.remaining_traffic_gb),
            totalTrafficGb: toGb(pkgJson.data.traffic_limit ?? pkgJson.data.total_traffic_gb),
            expirationDate: pkgJson.data.expired_at || pkgJson.data.expiration_date,
            activeProxies: pkgJson.data.is_active ? 1 : 0,
          };
        }
      } catch (e: any) {
        console.warn('[ProxySellerService] Falha ao obter dados de resident/package:', e.message || e);
      }

      // 2. Buscar listas ativas de endpoints residenciais via 'resident/lists'
      let lists: ProxySellerResidentItem[] = [];
      try {
        const listJson = await this.requestJson(`${this.BASE_URL}/${trimmedKey}/resident/lists`, {
          method: 'GET',
          signal: AbortSignal.timeout(10000),
        });

        const rawItems = Array.isArray(listJson.data)
          ? listJson.data
          : (Array.isArray(listJson.data?.items) ? listJson.data.items : []);

        if (listJson.status === 'success' && rawItems.length > 0) {
          lists = rawItems.map((item: any) => ({
            id: item.id,
            title: item.title,
            login: item.login,
            password: item.password,
            whitelist: item.whitelist,
            rotation: item.rotation,
            geo: item.geo,
            export: item.export,
          }));
        }
      } catch (e: any) {
        console.warn('[ProxySellerService] Falha ao obter resident/lists:', e.message || e);
      }

      return {
        success: true,
        package: pkg || { remainingTrafficGb: 0, totalTrafficGb: 0 },
        lists,
      };
    } catch (err: any) {
      console.error('[ProxySellerService] getResidentialInfo error:', err);
      return { success: false, error: err.message || 'Erro ao obter dados de proxies residenciais' };
    }
  }

  static async updateRotation(
    apiKey: string,
    listId: number,
    rotationSeconds: number
  ): Promise<{ success: boolean; data?: any; error?: string }> {
    try {
      const trimmedKey = apiKey.trim();
      const json = await this.requestJson(`${this.BASE_URL}/${trimmedKey}/resident/list/rotation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          id: listId,
          rotation: rotationSeconds,
        }),
        signal: AbortSignal.timeout(10000),
      });

      if (json.status === 'success') {
        return { success: true, data: json.data };
      }
      return { success: false, error: this.formatErrorMessage(json.errors?.[0]) };
    } catch (err: any) {
      return { success: false, error: err.message || 'Erro ao atualizar rotação do proxy residencial' };
    }
  }

  static async getIspProxies(apiKey: string): Promise<{
    success: boolean;
    items?: ProxySellerIspItem[];
    error?: string;
  }> {
    try {
      const trimmedKey = apiKey.trim();
      let items: ProxySellerIspItem[] = [];
      const seenIps = new Set<string>();

      const parseProxyItem = (it: any): ProxySellerIspItem => {
        const socksPort = Number(it.port_socks || it.port_socks5 || it.portSocks || it.portSocks5 || 50101);
        const httpPort = Number(it.port_http || it.portHttp || 50100);
        const countryCode = (it.country_alpha3 || it.country_code || it.country || 'USA').toUpperCase();

        return {
          id: String(it.id || it.ip),
          ip: it.ip,
          portHttp: httpPort,
          portSocks5: socksPort,
          login: it.login,
          password: it.password,
          country: countryCode,
          expiredAt: it.date_end || it.expired_at || it.expiredAt,
          status: it.status || it.status_type || 'active',
        };
      };

      // 1. Busca proxies ISP
      try {
        const jsonIsp = await this.requestJson(`${this.BASE_URL}/${trimmedKey}/proxy/list/isp`, {
          method: 'GET',
          signal: AbortSignal.timeout(10000),
        });
        if (jsonIsp.status === 'success' && Array.isArray(jsonIsp.data?.items)) {
          for (const it of jsonIsp.data.items) {
            if (it.ip && !seenIps.has(it.ip)) {
              seenIps.add(it.ip);
              items.push(parseProxyItem(it));
            }
          }
        }
      } catch (e: any) {
        console.warn('[ProxySellerService] Erro ao buscar lista ISP:', e.message || e);
      }

      // 2. Busca proxies IPv4 dedicados
      try {
        const jsonIpv4 = await this.requestJson(`${this.BASE_URL}/${trimmedKey}/proxy/list/ipv4`, {
          method: 'GET',
          signal: AbortSignal.timeout(10000),
        });
        if (jsonIpv4.status === 'success' && Array.isArray(jsonIpv4.data?.items)) {
          for (const it of jsonIpv4.data.items) {
            if (it.ip && !seenIps.has(it.ip)) {
              seenIps.add(it.ip);
              items.push(parseProxyItem(it));
            }
          }
        }
      } catch (e: any) {
        console.warn('[ProxySellerService] Erro ao buscar lista IPv4:', e.message || e);
      }

      return { success: true, items };
    } catch (err: any) {
      console.error('[ProxySellerService] getIspProxies error:', err);
      return { success: false, error: err.message || 'Erro ao buscar proxies ISP/IPv4' };
    }
  }

  static async checkCardSubscription(apiKey: string): Promise<{
    success: boolean;
    hasCard: boolean;
    cardName?: string;
    error?: string;
  }> {
    try {
      const trimmedKey = apiKey.trim();

      // Consulta os métodos de pagamento da conta
      const json = await this.requestJson(`${this.BASE_URL}/${trimmedKey}/balance/payments/list`, {
        method: 'GET',
        signal: AbortSignal.timeout(10000),
      });

      if (json.status === 'success' && Array.isArray(json.data?.items)) {
        const cardItem = json.data.items.find(
          (it: any) => String(it.id) === '43' || String(it.name || '').toLowerCase().includes('subscribed')
        );
        if (cardItem) {
          return { success: true, hasCard: true, cardName: cardItem.name };
        }
        return { success: true, hasCard: false };
      }

      return { success: false, hasCard: false, error: this.formatErrorMessage(json.errors?.[0]) };
    } catch (err: any) {
      return { success: false, hasCard: false, error: err.message || 'Erro ao verificar cartão' };
    }
  }

  static async buyProxy(
    apiKey: string,
    params: {
      sectionCode?: string;
      countryId?: string | number;
      periodId?: string;
      quantity?: number;
      protocol?: string;
      tarifId?: string | number;
      paymentId?: string | number;
    }
  ): Promise<{ success: boolean; data?: any; error?: string }> {
    try {
      const trimmedKey = apiKey.trim();
      const isResident = !!params.tarifId || params.sectionCode === 'resident';
      const paymentNum = this.resolvePaymentId(params.paymentId);

      let bodyPayload: any;

      if (isResident) {
        bodyPayload = {
          tarifId: this.resolveTarifId(params.tarifId),
          paymentId: paymentNum,
        };
      } else {
        const numericCountryId = await this.resolveCountryId(apiKey, params.countryId || 'USA');
        bodyPayload = {
          sectionCode: params.sectionCode || 'isp',
          countryId: numericCountryId,
          periodId: params.periodId || '1m',
          quantity: params.quantity || 1,
          paymentId: paymentNum,
          customTargetName: 'All sites',
        };
      }

      const json = await this.requestJson(`${this.BASE_URL}/${trimmedKey}/order/make`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(15000),
      });

      if (json.status === 'success') {
        return { success: true, data: json.data };
      }
      return { success: false, error: this.formatErrorMessage(json.errors?.[0]) };
    } catch (err: any) {
      return { success: false, error: err.message || 'Falha ao efetuar compra de proxy' };
    }
  }

  static async calculateOrder(
    apiKey: string,
    params: { sectionCode?: string; countryId?: string | number; periodId?: string; quantity?: number; paymentId?: string | number; tarifId?: string | number }
  ): Promise<{
    success: boolean;
    data?: {
      price: number;
      total: number;
      currency: string;
      discount?: number;
      balance?: number;
      warning?: string;
    };
    error?: string;
  }> {
    try {
      const trimmedKey = apiKey.trim();
      const isResident = !!params.tarifId || params.sectionCode === 'resident';
      const paymentNum = this.resolvePaymentId(params.paymentId);

      let bodyPayload: any;

      if (isResident) {
        bodyPayload = {
          tarifId: this.resolveTarifId(params.tarifId),
          paymentId: paymentNum,
        };
      } else {
        const numericCountryId = await this.resolveCountryId(apiKey, params.countryId || 'USA');
        bodyPayload = {
          sectionCode: params.sectionCode || 'isp',
          countryId: numericCountryId,
          periodId: params.periodId || '1m',
          quantity: params.quantity || 1,
          paymentId: paymentNum,
          customTargetName: 'All sites',
        };
      }

      const json = await this.requestJson(`${this.BASE_URL}/${trimmedKey}/order/calc`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(10000),
      });

      if (json.status === 'success' && json.data) {
        return {
          success: true,
          data: {
            price: Number(json.data.price || 0),
            total: Number(json.data.total || 0),
            currency: json.data.currency || 'USD',
            discount: Number(json.data.discount || 0),
            balance: Number(json.data.balance || 0),
            warning: json.data.warning || '',
          },
        };
      }
      return { success: false, error: this.formatErrorMessage(json.errors?.[0]) };
    } catch (err: any) {
      return { success: false, error: err.message || 'Erro ao calcular valor do pedido' };
    }
  }

  static async getReferenceList(apiKey: string, type: string = 'isp'): Promise<{
    success: boolean;
    countries?: Array<{ id: string | number; name: string; code?: string }>;
    periods?: Array<{ id: string; name: string }>;
    tarifs?: Array<{ id: number; name: string; trafficGb?: number; price?: number }>;
    error?: string;
  }> {
    try {
      const trimmedKey = apiKey.trim();
      const json = await this.requestJson(`${this.BASE_URL}/${trimmedKey}/reference/list/${type}`, {
        method: 'GET',
        signal: AbortSignal.timeout(10000),
      });

      if (json.status === 'success' && json.data) {
        const item = json.data.items || json.data;
        const countries = Array.isArray(item?.country)
          ? item.country.map((c: any) => ({
              id: c.id,
              name: c.name,
              code: c.alpha3 || c.alpha2 || c.name,
            }))
          : [];
        const periods = Array.isArray(item?.period)
          ? item.period.map((p: any) => ({
              id: String(p.id),
              name: p.name,
            }))
          : [];
        const tarifs = Array.isArray(item?.tarifs || item?.tarif)
          ? (item.tarifs || item.tarif).map((t: any) => ({
              id: t.id,
              name: t.name || `${t.traffic} GB`,
              trafficGb: t.traffic,
              price: t.price,
            }))
          : [];

        return { success: true, countries, periods, tarifs };
      }
      return { success: false, error: this.formatErrorMessage(json.errors?.[0]) };
    } catch (err: any) {
      return { success: false, error: err.message || 'Erro ao carregar catálogo do Proxy Seller' };
    }
  }
}
