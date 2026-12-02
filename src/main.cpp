#include <Arduino.h>
#include <Wire.h>
#include <WiFi.h>
#include <HTTPClient.h>
#include <Adafruit_ADS1X15.h>
#include "MAX30105.h"
#include <LiquidCrystal_I2C.h>
#include <ArduinoJson.h>
#include "config.h"

// =========================================================================
// OBJETOS DE HARDWARE
// =========================================================================
Adafruit_ADS1115 ads;
MAX30105 maxSensor;
LiquidCrystal_I2C* lcd = nullptr;
uint8_t enderecoLCD = 0;

// =========================================================================
// ESTRUTURAS DE DADOS E DIAGNOSTICO
// =========================================================================
struct StatusHardware {
  bool maxOnline  = false;
  bool adsOnline  = false;
  bool lcdOnline  = false;
  bool wifiOnline = false;

  const char* maxStatus    = "OFFLINE";
  const char* adsStatus    = "OFFLINE";
  const char* mcpStatus    = "INDISPONIVEL";
  const char* mosfetStatus = "STANDBY";
  const char* lcdStatus    = "OFFLINE";
  const char* saudeGeral   = "FALHA";

  int ultimoHttpCode = 0;
};

struct LeituraSensores {
  bool     dedoDetectado      = false;
  uint32_t irBruto            = 0;
  uint32_t redBruto           = 0;
  float    irFiltrado         = 0.0f;
  float    redFiltrado        = 0.0f;

  float    mcpBaseV           = 0.0f;
  float    mcpBaseFiltradoV   = 0.0f;
  float    mcpJitterV         = 0.0f;
  float    ledOnV             = 0.0f;
  float    delta940Mv         = 0.0f;
  float    delta940FiltradoMv = 0.0f;
};

StatusHardware hw;
LeituraSensores dados;

// Controle de estado e temporizadores (nao-bloqueantes)
bool filtroIniciado       = false;
bool modoTesteBancada     = false; // Comando 't' no Serial forca pulso 940nm sem dedo
int  debounceEntradaDedo  = 0;
int  debounceSaidaDedo    = 0;

unsigned long ultimoEnvioMs       = 0;
unsigned long ultimaTentativaWifi = 0;
String        ultimaSaudeEnviada  = "";

// =========================================================================
// UTILITARIOS: I2C E FILTROS DIGITAIS
// =========================================================================
bool dispositivoI2CPresente(uint8_t endereco) {
  Wire.beginTransmission(endereco);
  return (Wire.endTransmission() == 0);
}

float calcularMediana(float* valores, int tamanho) {
  float copia[AMOSTRAS_MEDIANA];
  for (int i = 0; i < tamanho; i++) copia[i] = valores[i];

  for (int i = 1; i < tamanho; i++) {
    float chave = copia[i];
    int j = i - 1;
    while (j >= 0 && copia[j] > chave) {
      copia[j + 1] = copia[j];
      j--;
    }
    copia[j + 1] = chave;
  }
  return copia[tamanho / 2];
}

float aplicarEMA(float anterior, float atual, float alpha) {
  return (alpha * atual) + ((1.0f - alpha) * anterior);
}

// =========================================================================
// GERENCIAMENTO DE MODULOS (AUTO-CHECK + ECONOMIA DE ENERGIA)
// =========================================================================
void configurarMaxStandby() {
  maxSensor.setPulseAmplitudeRed(0x00);            // RED desligado p/ poupar energia
  maxSensor.setPulseAmplitudeIR(MAX_LED_STANDBY);  // IR minimo so p/ proximidade
  maxSensor.setPulseAmplitudeGreen(0x00);
}

void configurarMaxAtivo() {
  maxSensor.setPulseAmplitudeRed(MAX_LED_ATIVO);
  maxSensor.setPulseAmplitudeIR(MAX_LED_ATIVO);
  maxSensor.setPulseAmplitudeGreen(0x00);
}

void verificarConexaoModulos() {
  // 1. MAX30105
  if (!hw.maxOnline && dispositivoI2CPresente(ADDR_MAX30105)) {
    if (maxSensor.begin(Wire, I2C_SPEED_STANDARD)) {
      maxSensor.setup(MAX_LED_STANDBY, 4, 2, 100, 411, 4096);
      configurarMaxStandby();
      hw.maxOnline = true;
      Serial.println(">>> [INIT] MAX30105 (0x57) conectado em modo STANDBY.");
    }
  } else if (hw.maxOnline && !dispositivoI2CPresente(ADDR_MAX30105)) {
    hw.maxOnline = false;
    dados.dedoDetectado = false;
  }

  // 2. ADS1115
  if (!hw.adsOnline && dispositivoI2CPresente(ADDR_ADS1115)) {
    ads.setGain(GAIN_ONE);
    ads.setDataRate(RATE_ADS1115_860SPS);
    if (ads.begin(ADDR_ADS1115)) {
      hw.adsOnline = true;
      Serial.println(">>> [INIT] ADS1115 (0x48) conectado (860 SPS).");
    }
  } else if (hw.adsOnline && !dispositivoI2CPresente(ADDR_ADS1115)) {
    hw.adsOnline = false;
    digitalWrite(PINO_MOSFET, LOW);
  }

  // 3. LCD 16x2
  if (!hw.lcdOnline) {
    uint8_t addr = 0;
    if (dispositivoI2CPresente(ADDR_LCD_1)) addr = ADDR_LCD_1;
    else if (dispositivoI2CPresente(ADDR_LCD_2)) addr = ADDR_LCD_2;

    if (addr != 0) {
      if (lcd != nullptr) delete lcd;
      enderecoLCD = addr;
      lcd = new LiquidCrystal_I2C(enderecoLCD, 16, 2);
      lcd->init();
      lcd->backlight();
      hw.lcdOnline = true;
      Serial.printf(">>> [INIT] LCD conectado em 0x%02X.\n", enderecoLCD);
    }
  } else if (!dispositivoI2CPresente(enderecoLCD)) {
    hw.lcdOnline = false;
  }
}

// =========================================================================
// LEITURA + FILTRAGEM + DIAGNOSTICO DO MAX30105
// =========================================================================
void processarMAX30105() {
  if (!hw.maxOnline) {
    hw.maxStatus = "OFFLINE";
    dados.dedoDetectado = false;
    dados.irBruto = 0;
    dados.redBruto = 0;
    return;
  }

  dados.irBruto  = maxSensor.getIR();
  dados.redBruto = maxSensor.getRed();

  // Verifica leitura travada em zero (falha interna/barramento)
  if (dados.irBruto == 0 && dados.redBruto == 0) {
    hw.maxStatus = "ERRO_LEITURA_ZERO";
    hw.maxOnline = false;
    dados.dedoDetectado = false;
    return;
  }

  // Maquina de estados com histerese (so ativa leitura completa com dedo)
  if (!dados.dedoDetectado) {
    if (dados.irBruto >= MAX_IR_LIMIAR_ENTRADA) {
      debounceEntradaDedo++;
      if (debounceEntradaDedo >= 2) {
        dados.dedoDetectado = true;
        debounceEntradaDedo = 0;
        debounceSaidaDedo   = 0;
        filtroIniciado      = false;
        configurarMaxAtivo();
        delay(80); // Estabilizacao dos LEDs
        dados.irBruto  = maxSensor.getIR();
        dados.redBruto = maxSensor.getRed();
        Serial.println(">>> [MAX30105] Dedo detectado! Iniciando coleta ativa.");
      }
    } else {
      debounceEntradaDedo = 0;
    }
  } else {
    if (dados.irBruto < MAX_IR_LIMIAR_SAIDA) {
      debounceSaidaDedo++;
      if (debounceSaidaDedo >= 3) {
        dados.dedoDetectado = false;
        debounceSaidaDedo   = 0;
        configurarMaxStandby();
        digitalWrite(PINO_MOSFET, LOW);
        Serial.println(">>> [MAX30105] Dedo removido. Retornando ao STANDBY.");
      }
    } else {
      debounceSaidaDedo = 0;
    }
  }

  // Avaliacao de integridade e filtro EMA
  if (dados.irBruto >= MAX_VALOR_SATURACAO || dados.redBruto >= MAX_VALOR_SATURACAO) {
    hw.maxStatus = "ERRO_SATURADO";
  } else if (dados.dedoDetectado) {
    hw.maxStatus = "OK_LENDO";
    if (!filtroIniciado) {
      dados.irFiltrado  = static_cast<float>(dados.irBruto);
      dados.redFiltrado = static_cast<float>(dados.redBruto);
    } else {
      dados.irFiltrado  = aplicarEMA(dados.irFiltrado, static_cast<float>(dados.irBruto), EMA_ALPHA_OPTICO);
      dados.redFiltrado = aplicarEMA(dados.redFiltrado, static_cast<float>(dados.redBruto), EMA_ALPHA_OPTICO);
    }
  } else {
    hw.maxStatus = "STANDBY_SEM_DEDO";
    dados.irFiltrado  = 0.0f;
    dados.redFiltrado = 0.0f;
  }
}

// =========================================================================
// LEITURA + FILTRAGEM + DIAGNOSTICO DO ADS1115 / MCP6002 / BPW34 / MOSFET
// =========================================================================
void processarCanal940nm() {
  if (!hw.adsOnline) {
    hw.adsStatus    = "OFFLINE";
    hw.mcpStatus    = "INDISPONIVEL";
    hw.mosfetStatus = "INDISPONIVEL";
    digitalWrite(PINO_MOSFET, LOW);
    return;
  }

  hw.adsStatus = "OK";
  bool dispararLed = (dados.dedoDetectado || modoTesteBancada);

  float amostrasOff[AMOSTRAS_MEDIANA];
  float amostrasOn[AMOSTRAS_MEDIANA];
  float amostrasDelta[AMOSTRAS_MEDIANA];

  float minOff = 5.0f;
  float maxOff = 0.0f;

  for (int i = 0; i < AMOSTRAS_MEDIANA; i++) {
    digitalWrite(PINO_MOSFET, LOW);
    delay(6);
    float off1 = ads.computeVolts(ads.readADC_SingleEnded(0));

    if (dispararLed) {
      digitalWrite(PINO_MOSFET, HIGH);
      delay(7);
      float on1 = ads.computeVolts(ads.readADC_SingleEnded(0));

      digitalWrite(PINO_MOSFET, LOW);
      delay(6);
      float off2 = ads.computeVolts(ads.readADC_SingleEnded(0));

      float baseCiclo = (off1 + off2) * 0.5f;
      amostrasOff[i]   = baseCiclo;
      amostrasOn[i]    = on1;
      amostrasDelta[i] = (on1 - baseCiclo) * 1000.0f;

      if (baseCiclo < minOff) minOff = baseCiclo;
      if (baseCiclo > maxOff) maxOff = baseCiclo;
    } else {
      amostrasOff[i]   = off1;
      amostrasOn[i]    = off1;
      amostrasDelta[i] = 0.0f;

      if (off1 < minOff) minOff = off1;
      if (off1 > maxOff) maxOff = off1;
    }
  }

  digitalWrite(PINO_MOSFET, LOW);

  // Filtro de Mediana (remove spikes) + Medicao de Jitter (pega fio/trilha flutuando)
  dados.mcpBaseV   = calcularMediana(amostrasOff, AMOSTRAS_MEDIANA);
  dados.ledOnV     = calcularMediana(amostrasOn, AMOSTRAS_MEDIANA);
  dados.delta940Mv = calcularMediana(amostrasDelta, AMOSTRAS_MEDIANA);
  dados.mcpJitterV = maxOff - minOff;

  // Filtro EMA sobre os valores limpos
  if (!filtroIniciado) {
    dados.mcpBaseFiltradoV   = dados.mcpBaseV;
    dados.delta940FiltradoMv = dados.delta940Mv;
    if (dados.dedoDetectado) filtroIniciado = true;
  } else {
    dados.mcpBaseFiltradoV   = aplicarEMA(dados.mcpBaseFiltradoV, dados.mcpBaseV, EMA_ALPHA_TENSAO);
    dados.delta940FiltradoMv = aplicarEMA(dados.delta940FiltradoMv, dados.delta940Mv, EMA_ALPHA_OPTICO);
  }

  // Diagnostico eletrico do MCP6002 + BPW34
  if (dados.mcpBaseV < MCP_TENSAO_MIN_CRITICA) {
    hw.mcpStatus = "ERRO_TENSAO_BAIXA_OU_FLUTUANDO";
  } else if (dados.mcpBaseV >= MCP_TENSAO_SATURADA) {
    hw.mcpStatus = "ERRO_SATURADO";
  } else if (dados.mcpJitterV > MCP_JITTER_MAX_V) {
    hw.mcpStatus = "ERRO_RUIDO_ALTO";
  } else if (dados.mcpBaseV < MCP_TENSAO_REF_MIN || dados.mcpBaseV > MCP_TENSAO_REF_MAX) {
    hw.mcpStatus = "ALERTA_REF_FORA_1V65";
  } else {
    hw.mcpStatus = "OK";
  }

  // Diagnostico eletrico/optico do MOSFET + LED 940nm
  if (!dispararLed) {
    hw.mosfetStatus = "STANDBY";
  } else if (dados.ledOnV >= LED940_TENSAO_SAT_V) {
    hw.mosfetStatus = "ERRO_SATURADO";
  } else if (dados.delta940Mv <= LED940_DELTA_INVERT_MV) {
    hw.mosfetStatus = "ERRO_BPW34_INVERTIDO";
  } else if (dados.delta940Mv < LED940_DELTA_MIN_OK_MV) {
    hw.mosfetStatus = "ERRO_SEM_RESPOSTA_LED";
  } else {
    hw.mosfetStatus = "OK";
  }
}

void avaliarSaudeGeral() {
  hw.lcdStatus = hw.lcdOnline ? "OK" : "OFFLINE";

  bool falhaCritica =
      !hw.maxOnline ||
      !hw.adsOnline ||
      strncmp(hw.maxStatus, "ERRO", 4) == 0 ||
      strncmp(hw.mcpStatus, "ERRO", 4) == 0 ||
      strncmp(hw.mosfetStatus, "ERRO", 4) == 0;

  bool alerta =
      !hw.lcdOnline ||
      strncmp(hw.mcpStatus, "ALERTA", 6) == 0;

  if (falhaCritica)      hw.saudeGeral = "FALHA";
  else if (alerta)       hw.saudeGeral = "ALERTA";
  else                   hw.saudeGeral = "OK";
}

// =========================================================================
// WI-FI E ENVIO JSON PARA O SITE DO MATHEUS
// =========================================================================
void gerenciarWiFi() {
  if (!HABILITAR_WIFI) {
    hw.wifiOnline = false;
    return;
  }

  if (WiFi.status() == WL_CONNECTED) {
    if (!hw.wifiOnline) {
      hw.wifiOnline = true;
      Serial.printf(">>> [WIFI] Conectado! IP: %s | RSSI: %d dBm\n",
                    WiFi.localIP().toString().c_str(), WiFi.RSSI());
    }
    return;
  }

  hw.wifiOnline = false;
  if (millis() - ultimaTentativaWifi >= INTERVALO_RECONEXAO_WIFI) {
    ultimaTentativaWifi = millis();
    Serial.println(">>> [WIFI] Tentando conectar...");
    WiFi.begin(WIFI_SSID, WIFI_PASS);
  }
}

void enviarParaServidor(bool forcarEnvio) {
  if (!HABILITAR_ENVIO_API || !hw.wifiOnline) return;

  unsigned long agora = millis();
  unsigned long intervalo = dados.dedoDetectado ? INTERVALO_ENVIO_ATIVO_MS : INTERVALO_HEARTBEAT_MS;
  bool mudouSaude = (ultimaSaudeEnviada != hw.saudeGeral);

  if (!forcarEnvio && !mudouSaude && (agora - ultimoEnvioMs < intervalo)) {
    return;
  }

  JsonDocument doc;
  doc["device_id"]      = DEVICE_ID;
  doc["uptime_ms"]      = agora;
  doc["modo"]           = dados.dedoDetectado ? "ATIVO" : "STANDBY";
  doc["dedo_detectado"] = dados.dedoDetectado;
  doc["saude_geral"]    = hw.saudeGeral;

  // Bloco de dados (brutos + filtrados)
  JsonObject leituras = doc["dados"].to<JsonObject>();
  leituras["max_ir_bruto"]      = dados.irBruto;
  leituras["max_red_bruto"]     = dados.redBruto;
  leituras["max_ir_filtrado"]   = round(dados.irFiltrado * 10.0f) / 10.0f;
  leituras["max_red_filtrado"]  = round(dados.redFiltrado * 10.0f) / 10.0f;
  leituras["mcp_base_v"]        = round(dados.mcpBaseFiltradoV * 1000.0f) / 1000.0f;
  leituras["mcp_jitter_mv"]     = round(dados.mcpJitterV * 10000.0f) / 10.0f;
  leituras["led940_on_v"]       = round(dados.ledOnV * 1000.0f) / 1000.0f;
  leituras["led940_delta_mv"]   = round(dados.delta940FiltradoMv * 10.0f) / 10.0f;

  // Bloco de status de cada componente da PCB
  JsonObject diag = doc["diagnostico"].to<JsonObject>();
  diag["max30105"]    = hw.maxStatus;
  diag["ads1115"]     = hw.adsStatus;
  diag["mcp6002_bpw"] = hw.mcpStatus;
  diag["mosfet_940"]  = hw.mosfetStatus;
  diag["lcd"]         = hw.lcdStatus;
  diag["wifi_rssi"]   = WiFi.RSSI();

  String payload;
  serializeJson(doc, payload);

  HTTPClient http;
  http.setTimeout(3000);
  http.begin(API_URL);
  http.addHeader("Content-Type", "application/json");
  if (strlen(API_TOKEN) > 0) {
    http.addHeader("Authorization", String("Bearer ") + API_TOKEN);
  }

  hw.ultimoHttpCode = http.POST(payload);
  http.end();

  ultimoEnvioMs      = agora;
  ultimaSaudeEnviada = hw.saudeGeral;

  Serial.printf(">>> [API] POST enviado | HTTP %d | %s\n", hw.ultimoHttpCode, payload.c_str());
}

// =========================================================================
// INTERFACE LOCAL: DISPLAY LCD E MONITOR SERIAL
// =========================================================================
void atualizarLCD() {
  if (!hw.lcdOnline || lcd == nullptr) return;

  char linha0[17];
  char linha1[17];

  if (strcmp(hw.saudeGeral, "FALHA") == 0) {
    snprintf(linha0, sizeof(linha0), "FALHA HARDWARE! ");
    if (!hw.maxOnline)                        snprintf(linha1, sizeof(linha1), "MAX30105 OFFLINE");
    else if (!hw.adsOnline)                   snprintf(linha1, sizeof(linha1), "ADS1115 OFFLINE ");
    else if (strncmp(hw.mcpStatus, "ERRO", 4) == 0)
                                              snprintf(linha1, sizeof(linha1), "MCP:%-12.12s", hw.mcpStatus + 5);
    else                                      snprintf(linha1, sizeof(linha1), "940:%-12.12s", hw.mosfetStatus + 5);
  } else if (dados.dedoDetectado) {
    snprintf(linha0, sizeof(linha0), "IR:%-7lu W:%s", (unsigned long)dados.irFiltrado, hw.wifiOnline ? "OK" : "--");
    snprintf(linha1, sizeof(linha1), "B:%.2fV d:%+.0fmV", dados.mcpBaseFiltradoV, dados.delta940FiltradoMv);
  } else {
    snprintf(linha0, sizeof(linha0), "COLOQUE O DEDO  ");
    snprintf(linha1, sizeof(linha1), "B:%.2fV  W:%s   ", dados.mcpBaseFiltradoV, hw.wifiOnline ? "OK" : "--");
  }

  lcd->setCursor(0, 0);
  lcd->print(linha0);
  lcd->setCursor(0, 1);
  lcd->print(linha1);
}

void imprimirPainelSerial() {
  Serial.printf(
    "[%s] MAX:%s (IR=%lu->%.0f RED=%lu->%.0f) | MCP:%s (Base=%.3fV Jit=%.0fmV) | 940nm:%s (dV=%+.1fmV) | LCD:%s | WiFi:%s\n",
    hw.saudeGeral,
    hw.maxStatus,
    (unsigned long)dados.irBruto, dados.irFiltrado,
    (unsigned long)dados.redBruto, dados.redFiltrado,
    hw.mcpStatus, dados.mcpBaseFiltradoV, dados.mcpJitterV * 1000.0f,
    hw.mosfetStatus, dados.delta940FiltradoMv,
    hw.lcdStatus,
    hw.wifiOnline ? "OK" : "OFF"
  );
}

void lerComandosSerial() {
  while (Serial.available() > 0) {
    char cmd = Serial.read();
    if (cmd == 't' || cmd == 'T') {
      modoTesteBancada = !modoTesteBancada;
      Serial.printf(">>> [CMD] Teste de bancada (pulso 940nm sem dedo): %s\n",
                    modoTesteBancada ? "ATIVADO" : "DESATIVADO");
    }
  }
}

// =========================================================================
// SETUP E LOOP PRINCIPAL
// =========================================================================
void setup() {
  Serial.begin(115200);
  delay(800);

  pinMode(PINO_MOSFET, OUTPUT);
  digitalWrite(PINO_MOSFET, LOW);

  Wire.begin(PINO_SDA, PINO_SCL);
  Wire.setClock(100000);
  Wire.setTimeOut(50);

  if (HABILITAR_WIFI) {
    WiFi.mode(WIFI_STA);
    WiFi.begin(WIFI_SSID, WIFI_PASS);
    ultimaTentativaWifi = millis();
  }

  Serial.println("\n======================================================================");
  Serial.println("  SISTEMA PPG PCB - DIAGNOSTICO, FILTRAGEM E TELEMETRIA WI-FI");
  Serial.println("  Comando Serial: [t] Liga/Desliga teste do LED 940nm sem dedo");
  Serial.println("======================================================================");
}

void loop() {
  lerComandosSerial();
  gerenciarWiFi();
  verificarConexaoModulos();

  processarMAX30105();
  processarCanal940nm();
  avaliarSaudeGeral();

  atualizarLCD();
  imprimirPainelSerial();
  enviarParaServidor(false);

  // Intervalo menor coletando dedo; mais lento em standby p/ economizar energia
  delay(dados.dedoDetectado ? 200 : 500);
}