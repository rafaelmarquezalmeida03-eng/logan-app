// =============================================================
//  CONFIGURAÇÕES DO SITE — aqui você muda preços, área e regras.
//  Depois de mudar, salve no GitHub e o Render atualiza sozinho.
// =============================================================

// =============================================================
//  PREÇOS — TODOS OS NÚMEROS DA FÓRMULA FICAM AQUI
//  Vale para qualquer endereço, indo para o Logan ou vindo do Logan.
//
//  milhas_corrida = distância de carro entre o cliente e o Logan
//  milhas_desloc  = distância de carro entre o cliente e a sua casa,
//                   menos a franquia (nunca fica abaixo de 0)
//  meu_custo      = base + porMilhaCorrida × milhas_corrida + porMilhaDesloc × milhas_desloc
//  uber_estimado  = uberBase + uberPorMilha × milhas_corrida
//  Comfort        = o MENOR entre meu_custo e (fatorUber × uber_estimado),
//                   arredondado para dólar inteiro, nunca abaixo do mínimo
//  XL             = Comfort × multiplicadorXL (arredondado)
// =============================================================
const PRECO = {
  base: 34,                 // valor fixo de toda corrida ($)
  porMilhaCorrida: 1.70,    // $ por milha entre o cliente e o Logan
  porMilhaDesloc: 0.40,     // $ por milha entre o cliente e a sua casa (depois da franquia)
  franquiaDesloc: 15,       // milhas de deslocamento que você NÃO cobra
  uberBase: 42,             // estimativa da Uber Comfort: valor fixo ($) — ajustado com preços reais (dez/2026)
  uberPorMilha: 1.30,       // estimativa da Uber Comfort: $ por milha da corrida — ajustado com preços reais (dez/2026)
  fatorUber: 0.92,          // nosso Comfort fica no máximo em 92% da Uber estimada
  minimo: 45,               // preço mínimo do Comfort ($)
  multiplicadorXL: 1.20,    // XL = Comfort + 20%
  uberXL: 1.22,             // Uber XL estimada = Uber Comfort estimada × 1,22 (só para comparação)
  economiaMinima: 3,        // só mostra "Save ~$" se a diferença for de $3 ou mais
  descontoIdaVolta: 0.10,   // 10% de desconto quando reserva ida e volta juntas
  sinal: 0.35,              // sinal de 35% cobrado na reserva
};

module.exports = {
  PRECO,
  // Nome que aparece no site (pode mudar no Render: BUSINESS_NAME)
  businessName: process.env.BUSINESS_NAME || 'Logan Private Car',

  // Telefone público para o cliente mandar mensagem (opcional).
  // Deixe vazio para não mostrar. No Render: PUBLIC_PHONE
  publicPhone: process.env.PUBLIC_PHONE || '',

  // Instagram da Vanessa (propaganda no site)
  instagram: 'vanessamarquezphoto',

  // Ponto de saída do motorista (usado só no cálculo, o cliente não vê)
  home: process.env.HOME_ADDRESS || 'East Bridgewater, MA',

  // Aeroporto Logan — uma ponta da viagem é SEMPRE o Logan
  logan: { lat: 42.3656, lng: -71.0096, name: 'Boston Logan International Airport (BOS)' },

  // (os números de preço estão no topo deste arquivo, em PRECO)
  pricing: { depositPercent: PRECO.sinal },

  // ÁREA DE ATENDIMENTO — só Massachusetts, ao sul da I-90 / dentro da I-95 até a South Shore
  serviceArea: {
    states: ['MA', 'RI', 'NH'],
    minLat: 41.40,       // sul: Newport, Fall River, New Bedford
    maxLat: 42.95,       // norte: Nashua, Derry (NH)
    minLon: -71.70,      // oeste: Marlborough, Milford, Providence, Warwick
    maxLon: -69.90,      // leste: Cape Cod (Barnstable)
    maxLegMiles: 85,     // distância máxima entre o cliente e o Logan
    minLegMiles: 1.5,    // endereço dentro do aeroporto não vale
    extraAllowedTowns: [],  // ex.: ['Framingham'] para liberar uma cidade
    blockedTowns: [],       // ex.: ['Revere'] para bloquear uma cidade
  },

  booking: {
    minHoursAhead: 3,    // reserva com pelo menos 3 horas de antecedência
    maxDaysAhead: 180,
    refundHours: 48,     // cancelou com 48h ou mais → devolve o sinal
  },

  vehicles: {
    comfort: { maxPassengers: 4 },
    xl: { maxPassengers: 7 },
  },
};
