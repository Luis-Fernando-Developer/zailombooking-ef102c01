// =============================================================================
// EDGE FUNCTION: openapi-spec
// AUTO-GERADO por scripts/generate-openapi.ts — NÃO EDITE À MÃO.
// Fonte de verdade: src/lib/endpoints-catalog.ts
//
// Self-contained: o spec está inline abaixo para compatibilidade com o deploy
// via dashboard do Supabase (que faz upload apenas do index.ts, sem arquivos
// auxiliares).
// =============================================================================

// deno-lint-ignore-file no-explicit-any
/* eslint-disable */

const spec = {
  "openapi": "3.1.0",
  "info": {
    "title": "Zailom Booking — Public API",
    "version": "1.0.0",
    "description": "API REST pública do Zailom Booking. Todos os endpoints requerem uma API key vinculada a uma empresa, enviada via header `Authorization: Bearer zlm_...` ou `x-api-key`. Os parâmetros de rota usam nomes semânticos no padrão OpenAPI, por exemplo `/services/{service_id}/employees`. Para integrações que usam templates, o mesmo endereço pode ser representado como `/v1/services/{{service_id}}/employees`; a ferramenta consumidora resolve o placeholder para o ID real antes de enviar a requisição HTTP. Essa convenção é independente de qualquer produto de automação e não exige que o consumidor seja o Zailom Flow.",
    "contact": {
      "name": "Zailom Booking",
      "url": "https://booking.zailom.com"
    }
  },
  "servers": [
    {
      "url": "https://api-booking.zailom.com/v1",
      "description": "Produção"
    }
  ],
  "tags": [
    {
      "name": "Serviços"
    },
    {
      "name": "Profissionais"
    },
    {
      "name": "Disponibilidade"
    },
    {
      "name": "Clientes"
    },
    {
      "name": "Reservas temporárias"
    },
    {
      "name": "Agendamentos"
    },
    {
      "name": "Pagamentos"
    },
    {
      "name": "Notificações"
    }
  ],
  "components": {
    "securitySchemes": {
      "BearerAuth": {
        "type": "http",
        "scheme": "bearer",
        "bearerFormat": "API Key",
        "description": "Envie sua API key como Bearer token."
      },
      "ApiKeyAuth": {
        "type": "apiKey",
        "in": "header",
        "name": "x-api-key",
        "description": "Alternativa ao Authorization Bearer."
      }
    }
  },
  "paths": {
    "/services": {
      "get": {
        "tags": [
          "Serviços"
        ],
        "summary": "Listar serviços",
        "description": "Retorna serviços e combos ativos da empresa vinculada à API key. Combo vem com id \"combo:<id>\", combo_id, type \"combo\", preço do combo e duração igual à soma atual dos itens; use esse id (ou combo_id) nas próximas chamadas.",
        "x-integration-template": "/v1/services",
        "x-business-variables": [],
        "operationId": "list_services",
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": [
                  {
                    "id": "uuid",
                    "name": "Corte masculino",
                    "duration_minutes": 30,
                    "price": 50
                  }
                ]
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/services/details/{service_id}": {
      "get": {
        "tags": [
          "Serviços"
        ],
        "summary": "Detalhes do serviço",
        "description": "Retorna os detalhes do serviço ou combo identificado por service_id (aceita \"combo:<id>\") no contexto da empresa vinculada à API key. Use o identificador retornado por GET /services; não use o nome como identificador.",
        "x-integration-template": "/v1/services/details/{{service_id}}",
        "x-business-variables": [
          {
            "name": "service_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador do serviço",
            "businessVariable": "service_id",
            "template": "{{service_id}}"
          }
        ],
        "operationId": "get_service",
        "parameters": [
          {
            "name": "service_id",
            "in": "path",
            "required": true,
            "description": "Identificador do serviço",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "service_id",
            "x-template-placeholder": "{{service_id}}",
            "example": "123e4567-e89b-12d3-a456-426614174000"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "id": "uuid",
                  "name": "Corte masculino",
                  "duration_minutes": 30,
                  "price": 50
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/services/{service_id}/duration": {
      "get": {
        "tags": [
          "Serviços"
        ],
        "summary": "Duração do serviço",
        "description": "Retorna a duração em minutos do serviço identificado por service_id. Use o identificador retornado por GET /services.",
        "x-integration-template": "/v1/services/{{service_id}}/duration",
        "x-business-variables": [
          {
            "name": "service_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador do serviço",
            "businessVariable": "service_id",
            "template": "{{service_id}}"
          }
        ],
        "operationId": "get_service_duration",
        "parameters": [
          {
            "name": "service_id",
            "in": "path",
            "required": true,
            "description": "Identificador do serviço",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "service_id",
            "x-template-placeholder": "{{service_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "duration_minutes": 30
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/services/{service_id}/price": {
      "get": {
        "tags": [
          "Serviços"
        ],
        "summary": "Preço do serviço",
        "description": "Retorna o preço do serviço identificado por service_id. Use o identificador retornado por GET /services.",
        "x-integration-template": "/v1/services/{{service_id}}/price",
        "x-business-variables": [
          {
            "name": "service_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador do serviço",
            "businessVariable": "service_id",
            "template": "{{service_id}}"
          }
        ],
        "operationId": "get_service_price",
        "parameters": [
          {
            "name": "service_id",
            "in": "path",
            "required": true,
            "description": "Identificador do serviço",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "service_id",
            "x-template-placeholder": "{{service_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "price": 50
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/services/{service_id}/employees": {
      "get": {
        "tags": [
          "Serviços"
        ],
        "summary": "Listar profissionais do serviço",
        "description": "Lista profissionais ativos e agendáveis habilitados ao serviço/combo de service_id (combo: precisa executar todos os itens e ter slot real na janela).",
        "x-integration-template": "/v1/services/{{service_id}}/employees",
        "x-business-variables": [
          {
            "name": "service_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador do serviço",
            "businessVariable": "service_id",
            "template": "{{service_id}}"
          }
        ],
        "operationId": "service_employees",
        "parameters": [
          {
            "name": "service_id",
            "in": "path",
            "required": true,
            "description": "Identificador do serviço",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "service_id",
            "x-template-placeholder": "{{service_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": [
                  {
                    "id": "uuid",
                    "name": "João"
                  }
                ]
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/employees": {
      "get": {
        "tags": [
          "Profissionais"
        ],
        "summary": "Listar profissionais",
        "description": "Lista profissionais ativos. Filtre por `service_id` (aceita \"combo:<id>\") ou `combo_id`; filtrando, só quem executa a oferta e tem slot real.",
        "x-integration-template": "/v1/employees?service_id={{service_id}}&combo_id={{combo_id}}",
        "x-business-variables": [
          {
            "name": "service_id",
            "location": "query",
            "type": "string",
            "required": false,
            "description": "Filtra por serviço ou combo:<id>",
            "businessVariable": "service_id",
            "template": "{{service_id}}"
          },
          {
            "name": "combo_id",
            "location": "query",
            "type": "uuid",
            "required": false,
            "description": "Alternativa explícita ao service_id combo:<id>",
            "businessVariable": "combo_id",
            "template": "{{combo_id}}"
          }
        ],
        "operationId": "list_employees",
        "parameters": [
          {
            "name": "service_id",
            "in": "query",
            "required": false,
            "description": "Filtra por serviço ou combo:<id>",
            "schema": {
              "type": "string"
            },
            "x-business-variable": "service_id",
            "x-template-placeholder": "{{service_id}}",
            "example": "123e4567-e89b-12d3-a456-426614174000"
          },
          {
            "name": "combo_id",
            "in": "query",
            "required": false,
            "description": "Alternativa explícita ao service_id combo:<id>",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "combo_id",
            "x-template-placeholder": "{{combo_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": [
                  {
                    "id": "uuid",
                    "name": "João",
                    "role": "Barbeiro"
                  }
                ]
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/employees/{employee_id}": {
      "get": {
        "tags": [
          "Profissionais"
        ],
        "summary": "Detalhes do profissional",
        "description": "Retorna os dados do profissional identificado por employee_id.",
        "x-integration-template": "/v1/employees/{{employee_id}}",
        "x-business-variables": [
          {
            "name": "employee_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador do profissional",
            "businessVariable": "employee_id",
            "template": "{{employee_id}}"
          }
        ],
        "operationId": "get_employee",
        "parameters": [
          {
            "name": "employee_id",
            "in": "path",
            "required": true,
            "description": "Identificador do profissional",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "employee_id",
            "x-template-placeholder": "{{employee_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "id": "uuid",
                  "name": "João",
                  "role": "Barbeiro",
                  "is_active": true
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/employees/{employee_id}/interval": {
      "get": {
        "tags": [
          "Profissionais"
        ],
        "summary": "Agenda ocupada por intervalo",
        "description": "Retorna os agendamentos ativos do profissional identificado por employee_id no intervalo informado. Use date_init para a data inicial e date_end para a data final, ambas no formato YYYY-MM-DD. Substitua os placeholders pelos valores reais antes de enviar a requisição.",
        "x-integration-template": "/v1/employees/{{employee_id}}/interval?date_init={{date_init}}&date_end={{date_end}}",
        "x-business-variables": [
          {
            "name": "employee_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador do profissional retornado pela API",
            "businessVariable": "employee_id",
            "template": "{{employee_id}}"
          },
          {
            "name": "date_init",
            "location": "query",
            "type": "date",
            "required": true,
            "description": "Data inicial do intervalo (YYYY-MM-DD). Use date_init na query string.",
            "businessVariable": "date_init",
            "template": "{{date_init}}"
          },
          {
            "name": "date_end",
            "location": "query",
            "type": "date",
            "required": true,
            "description": "Data final do intervalo (YYYY-MM-DD). Use date_end na query string.",
            "businessVariable": "date_end",
            "template": "{{date_end}}"
          }
        ],
        "operationId": "employee_busy",
        "parameters": [
          {
            "name": "employee_id",
            "in": "path",
            "required": true,
            "description": "Identificador do profissional retornado pela API",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "employee_id",
            "x-template-placeholder": "{{employee_id}}"
          },
          {
            "name": "date_init",
            "in": "query",
            "required": true,
            "description": "Data inicial do intervalo (YYYY-MM-DD). Use date_init na query string.",
            "schema": {
              "type": "string",
              "format": "date"
            },
            "x-business-variable": "date_init",
            "x-template-placeholder": "{{date_init}}",
            "example": "2026-10-05"
          },
          {
            "name": "date_end",
            "in": "query",
            "required": true,
            "description": "Data final do intervalo (YYYY-MM-DD). Use date_end na query string.",
            "schema": {
              "type": "string",
              "format": "date"
            },
            "x-business-variable": "date_end",
            "x-template-placeholder": "{{date_end}}",
            "example": "2026-10-31"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": [
                  {
                    "id": "uuid",
                    "booking_date": "2026-07-10",
                    "start_time": "14:00",
                    "end_time": "14:30"
                  }
                ]
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/availability/dates": {
      "get": {
        "tags": [
          "Disponibilidade"
        ],
        "summary": "Dias disponíveis",
        "description": "Retorna os dias com ao menos um horário livre para a duração inteira do serviço/combo. Respeita escala, ausências, bloqueios, holds, limite de plano e suspensão (indisponível genérico, sem motivo interno). Informe employee_id, service_id (aceita combo:<id>) ou combo_id, date_init e date_end.",
        "x-integration-template": "/v1/availability/dates?employee_id={{employee_id}}&service_id={{service_id}}&combo_id={{combo_id}}&date_init={{date_init}}&date_end={{date_end}}",
        "x-business-variables": [
          {
            "name": "employee_id",
            "location": "query",
            "type": "uuid",
            "required": true,
            "description": "Identificador do profissional",
            "businessVariable": "employee_id",
            "template": "{{employee_id}}"
          },
          {
            "name": "service_id",
            "location": "query",
            "type": "string",
            "required": true,
            "description": "Serviço ou combo:<id> (ou use combo_id)",
            "businessVariable": "service_id",
            "template": "{{service_id}}"
          },
          {
            "name": "combo_id",
            "location": "query",
            "type": "uuid",
            "required": false,
            "description": "Alternativa explícita ao service_id combo:<id>",
            "businessVariable": "combo_id",
            "template": "{{combo_id}}"
          },
          {
            "name": "date_init",
            "location": "query",
            "type": "date",
            "required": true,
            "description": "Data inicial do intervalo (YYYY-MM-DD). Use date_init na query string.",
            "businessVariable": "date_init",
            "template": "{{date_init}}"
          },
          {
            "name": "date_end",
            "location": "query",
            "type": "date",
            "required": true,
            "description": "Data final do intervalo (YYYY-MM-DD). Use date_end na query string.",
            "businessVariable": "date_end",
            "template": "{{date_end}}"
          }
        ],
        "operationId": "availability_dates",
        "parameters": [
          {
            "name": "employee_id",
            "in": "query",
            "required": true,
            "description": "Identificador do profissional",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "employee_id",
            "x-template-placeholder": "{{employee_id}}"
          },
          {
            "name": "service_id",
            "in": "query",
            "required": true,
            "description": "Serviço ou combo:<id> (ou use combo_id)",
            "schema": {
              "type": "string"
            },
            "x-business-variable": "service_id",
            "x-template-placeholder": "{{service_id}}"
          },
          {
            "name": "combo_id",
            "in": "query",
            "required": false,
            "description": "Alternativa explícita ao service_id combo:<id>",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "combo_id",
            "x-template-placeholder": "{{combo_id}}"
          },
          {
            "name": "date_init",
            "in": "query",
            "required": true,
            "description": "Data inicial do intervalo (YYYY-MM-DD). Use date_init na query string.",
            "schema": {
              "type": "string",
              "format": "date"
            },
            "x-business-variable": "date_init",
            "x-template-placeholder": "{{date_init}}",
            "example": "2026-10-05"
          },
          {
            "name": "date_end",
            "in": "query",
            "required": true,
            "description": "Data final do intervalo (YYYY-MM-DD). Use date_end na query string.",
            "schema": {
              "type": "string",
              "format": "date"
            },
            "x-business-variable": "date_end",
            "x-template-placeholder": "{{date_end}}",
            "example": "2026-10-31"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": [
                  "2026-07-10",
                  "2026-07-11",
                  "2026-07-14"
                ]
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/availability/slots": {
      "get": {
        "tags": [
          "Disponibilidade"
        ],
        "summary": "Horários disponíveis no dia",
        "description": "Lista horários livres para a duração inteira do serviço/combo na data (YYYY-MM-DD). Empresa em limite/suspensão retorna slots vazios com aviso genérico.",
        "x-integration-template": "/v1/availability/slots?employee_id={{employee_id}}&service_id={{service_id}}&combo_id={{combo_id}}&date={{date}}",
        "x-business-variables": [
          {
            "name": "employee_id",
            "location": "query",
            "type": "uuid",
            "required": true,
            "description": "Identificador do profissional",
            "businessVariable": "employee_id",
            "template": "{{employee_id}}"
          },
          {
            "name": "service_id",
            "location": "query",
            "type": "string",
            "required": true,
            "description": "Serviço ou combo:<id> (ou use combo_id)",
            "businessVariable": "service_id",
            "template": "{{service_id}}"
          },
          {
            "name": "combo_id",
            "location": "query",
            "type": "uuid",
            "required": false,
            "description": "Alternativa explícita ao service_id combo:<id>",
            "businessVariable": "combo_id",
            "template": "{{combo_id}}"
          },
          {
            "name": "date",
            "location": "query",
            "type": "date",
            "required": true,
            "description": "Data (YYYY-MM-DD)",
            "businessVariable": "date",
            "template": "{{date}}"
          }
        ],
        "operationId": "availability_slots",
        "parameters": [
          {
            "name": "employee_id",
            "in": "query",
            "required": true,
            "description": "Identificador do profissional",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "employee_id",
            "x-template-placeholder": "{{employee_id}}"
          },
          {
            "name": "service_id",
            "in": "query",
            "required": true,
            "description": "Serviço ou combo:<id> (ou use combo_id)",
            "schema": {
              "type": "string"
            },
            "x-business-variable": "service_id",
            "x-template-placeholder": "{{service_id}}"
          },
          {
            "name": "combo_id",
            "in": "query",
            "required": false,
            "description": "Alternativa explícita ao service_id combo:<id>",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "combo_id",
            "x-template-placeholder": "{{combo_id}}"
          },
          {
            "name": "date",
            "in": "query",
            "required": true,
            "description": "Data (YYYY-MM-DD)",
            "schema": {
              "type": "string",
              "format": "date"
            },
            "x-business-variable": "date",
            "x-template-placeholder": "{{date}}",
            "example": "2026-10-05"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": [
                  "09:00",
                  "09:30",
                  "10:00",
                  "14:30"
                ]
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/availability/next": {
      "get": {
        "tags": [
          "Disponibilidade"
        ],
        "summary": "Próximo horário livre",
        "description": "Encontra o próximo horário livre para a duração inteira do serviço/combo, em janela de até 60 dias.",
        "x-integration-template": "/v1/availability/next?employee_id={{employee_id}}&service_id={{service_id}}&combo_id={{combo_id}}",
        "x-business-variables": [
          {
            "name": "employee_id",
            "location": "query",
            "type": "uuid",
            "required": true,
            "description": "Identificador do profissional",
            "businessVariable": "employee_id",
            "template": "{{employee_id}}"
          },
          {
            "name": "service_id",
            "location": "query",
            "type": "string",
            "required": true,
            "description": "Serviço ou combo:<id> (ou use combo_id)",
            "businessVariable": "service_id",
            "template": "{{service_id}}"
          },
          {
            "name": "combo_id",
            "location": "query",
            "type": "uuid",
            "required": false,
            "description": "Alternativa explícita ao service_id combo:<id>",
            "businessVariable": "combo_id",
            "template": "{{combo_id}}"
          }
        ],
        "operationId": "availability_next",
        "parameters": [
          {
            "name": "employee_id",
            "in": "query",
            "required": true,
            "description": "Identificador do profissional",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "employee_id",
            "x-template-placeholder": "{{employee_id}}"
          },
          {
            "name": "service_id",
            "in": "query",
            "required": true,
            "description": "Serviço ou combo:<id> (ou use combo_id)",
            "schema": {
              "type": "string"
            },
            "x-business-variable": "service_id",
            "x-template-placeholder": "{{service_id}}"
          },
          {
            "name": "combo_id",
            "in": "query",
            "required": false,
            "description": "Alternativa explícita ao service_id combo:<id>",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "combo_id",
            "x-template-placeholder": "{{combo_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "date": "2026-07-10",
                  "time": "09:00"
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/clients": {
      "get": {
        "tags": [
          "Clientes"
        ],
        "summary": "Buscar cliente por telefone/WhatsApp",
        "description": "Localiza um cliente pelo telefone/WhatsApp. Substitua {{phone}} pelo telefone do cliente; aceite os formatos E.164 ou nacional conforme a validação da API.",
        "x-integration-template": "/v1/clients?phone={{phone}}",
        "x-business-variables": [
          {
            "name": "phone",
            "location": "query",
            "type": "string",
            "required": true,
            "description": "Telefone/WhatsApp (E.164 ou nacional)",
            "businessVariable": "phone",
            "template": "{{phone}}"
          }
        ],
        "operationId": "find_client",
        "parameters": [
          {
            "name": "phone",
            "in": "query",
            "required": true,
            "description": "Telefone/WhatsApp (E.164 ou nacional)",
            "schema": {
              "type": "string"
            },
            "x-business-variable": "phone",
            "x-template-placeholder": "{{phone}}",
            "example": "5511999998888"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "id": "uuid",
                  "name": "Maria",
                  "phone": "5511999998888"
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      },
      "post": {
        "tags": [
          "Clientes"
        ],
        "summary": "Criar cliente",
        "description": "Cria um cliente. Se o telefone já existir na empresa, retorna o existente com existing=true (idempotente, sem duplicar nem alterar).",
        "x-integration-template": "/v1/clients",
        "x-business-variables": [
          {
            "name": "name",
            "location": "body",
            "type": "string",
            "required": true,
            "description": "Nome do cliente",
            "businessVariable": "name",
            "template": "{{name}}"
          },
          {
            "name": "phone",
            "location": "body",
            "type": "string",
            "required": true,
            "description": "Telefone/WhatsApp",
            "businessVariable": "phone",
            "template": "{{phone}}"
          },
          {
            "name": "email",
            "location": "body",
            "type": "string",
            "required": false,
            "description": "E-mail opcional",
            "businessVariable": "email",
            "template": "{{email}}"
          }
        ],
        "operationId": "create_client",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "name",
                  "phone"
                ],
                "properties": {
                  "name": {
                    "type": "string",
                    "description": "Nome do cliente",
                    "x-business-variable": "name",
                    "x-template-placeholder": "{{name}}"
                  },
                  "phone": {
                    "type": "string",
                    "description": "Telefone/WhatsApp",
                    "x-business-variable": "phone",
                    "x-template-placeholder": "{{phone}}"
                  },
                  "email": {
                    "type": "string",
                    "description": "E-mail opcional",
                    "x-business-variable": "email",
                    "x-template-placeholder": "{{email}}"
                  }
                }
              },
              "example": {
                "name": "Maria",
                "phone": "5511999998888"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "id": "uuid",
                  "name": "Maria",
                  "phone": "5511999998888"
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/clients/{client_id}": {
      "patch": {
        "tags": [
          "Clientes"
        ],
        "summary": "Atualizar cliente",
        "description": "Atualiza o cliente identificado por client_id. Não cria cliente novo. Envie somente os campos que deseja alterar.",
        "x-integration-template": "/v1/clients/{{client_id}}",
        "x-business-variables": [
          {
            "name": "client_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador do cliente",
            "businessVariable": "client_id",
            "template": "{{client_id}}"
          },
          {
            "name": "name",
            "location": "body",
            "type": "string",
            "required": false,
            "description": "Novo nome",
            "businessVariable": "name",
            "template": "{{name}}"
          },
          {
            "name": "phone",
            "location": "body",
            "type": "string",
            "required": false,
            "description": "Novo telefone/WhatsApp",
            "businessVariable": "phone",
            "template": "{{phone}}"
          },
          {
            "name": "email",
            "location": "body",
            "type": "string",
            "required": false,
            "description": "Novo e-mail; envie null para remover",
            "businessVariable": "email",
            "template": "{{email}}"
          }
        ],
        "operationId": "update_client",
        "parameters": [
          {
            "name": "client_id",
            "in": "path",
            "required": true,
            "description": "Identificador do cliente",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "client_id",
            "x-template-placeholder": "{{client_id}}"
          }
        ],
        "requestBody": {
          "required": false,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [],
                "properties": {
                  "name": {
                    "type": "string",
                    "description": "Novo nome",
                    "x-business-variable": "name",
                    "x-template-placeholder": "{{name}}"
                  },
                  "phone": {
                    "type": "string",
                    "description": "Novo telefone/WhatsApp",
                    "x-business-variable": "phone",
                    "x-template-placeholder": "{{phone}}"
                  },
                  "email": {
                    "type": "string",
                    "description": "Novo e-mail; envie null para remover",
                    "x-business-variable": "email",
                    "x-template-placeholder": "{{email}}"
                  }
                }
              },
              "example": {
                "name": "Maria Silva",
                "phone": "5511999998888"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "id": "uuid",
                  "name": "Maria Silva",
                  "phone": "5511999998888"
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/clients/{client_id}/bookings": {
      "get": {
        "tags": [
          "Clientes"
        ],
        "summary": "Agendamentos do cliente",
        "description": "Lista agendamentos passados e/ou futuros do cliente identificado por client_id. O parâmetro scope aceita upcoming, past ou all.",
        "x-integration-template": "/v1/clients/{{client_id}}/bookings?scope={{scope}}",
        "x-business-variables": [
          {
            "name": "client_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador do cliente",
            "businessVariable": "client_id",
            "template": "{{client_id}}"
          },
          {
            "name": "scope",
            "location": "query",
            "type": "enum",
            "required": false,
            "description": "upcoming | past | all (default: all)",
            "businessVariable": "scope",
            "template": "{{scope}}"
          }
        ],
        "operationId": "client_bookings",
        "parameters": [
          {
            "name": "client_id",
            "in": "path",
            "required": true,
            "description": "Identificador do cliente",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "client_id",
            "x-template-placeholder": "{{client_id}}"
          },
          {
            "name": "scope",
            "in": "query",
            "required": false,
            "description": "upcoming | past | all (default: all)",
            "schema": {
              "type": "string"
            },
            "x-business-variable": "scope",
            "x-template-placeholder": "{{scope}}",
            "example": "upcoming"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": [
                  {
                    "id": "uuid",
                    "booking_date": "2026-07-10",
                    "start_time": "14:00",
                    "status": "confirmed"
                  }
                ]
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/booking-holds": {
      "post": {
        "tags": [
          "Reservas temporárias"
        ],
        "summary": "Criar reserva temporária",
        "description": "Reserva temporariamente o horário para checkout online (serviço ou combo). O hold NÃO é agendamento: só vira agendamento real após pagamento confirmado + complete. Expira sozinho se não concluir.",
        "x-integration-template": "/v1/booking-holds",
        "x-business-variables": [
          {
            "name": "client_id",
            "location": "body",
            "type": "uuid",
            "required": true,
            "description": "Identificador do cliente",
            "businessVariable": "client_id",
            "template": "{{client_id}}"
          },
          {
            "name": "service_id",
            "location": "body",
            "type": "string",
            "required": true,
            "description": "Serviço ou combo:<id> (ou use combo_id)",
            "businessVariable": "service_id",
            "template": "{{service_id}}"
          },
          {
            "name": "combo_id",
            "location": "body",
            "type": "uuid",
            "required": false,
            "description": "Alternativa explícita ao service_id combo:<id>",
            "businessVariable": "combo_id",
            "template": "{{combo_id}}"
          },
          {
            "name": "employee_id",
            "location": "body",
            "type": "uuid",
            "required": true,
            "description": "Identificador do profissional",
            "businessVariable": "employee_id",
            "template": "{{employee_id}}"
          },
          {
            "name": "booking_date",
            "location": "body",
            "type": "date",
            "required": true,
            "description": "YYYY-MM-DD",
            "businessVariable": "booking_date",
            "template": "{{booking_date}}"
          },
          {
            "name": "booking_time",
            "location": "body",
            "type": "time",
            "required": true,
            "description": "HH:mm",
            "businessVariable": "booking_time",
            "template": "{{booking_time}}"
          },
          {
            "name": "hold_minutes",
            "location": "body",
            "type": "integer",
            "required": false,
            "description": "Duração do hold em minutos (1–30; padrão: 10)",
            "businessVariable": "hold_minutes",
            "template": "{{hold_minutes}}"
          }
        ],
        "operationId": "create_booking_hold",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "client_id",
                  "service_id",
                  "employee_id",
                  "booking_date",
                  "booking_time"
                ],
                "properties": {
                  "client_id": {
                    "type": "string",
                    "format": "uuid",
                    "description": "Identificador do cliente",
                    "x-business-variable": "client_id",
                    "x-template-placeholder": "{{client_id}}"
                  },
                  "service_id": {
                    "type": "string",
                    "description": "Serviço ou combo:<id> (ou use combo_id)",
                    "x-business-variable": "service_id",
                    "x-template-placeholder": "{{service_id}}"
                  },
                  "combo_id": {
                    "type": "string",
                    "format": "uuid",
                    "description": "Alternativa explícita ao service_id combo:<id>",
                    "x-business-variable": "combo_id",
                    "x-template-placeholder": "{{combo_id}}"
                  },
                  "employee_id": {
                    "type": "string",
                    "format": "uuid",
                    "description": "Identificador do profissional",
                    "x-business-variable": "employee_id",
                    "x-template-placeholder": "{{employee_id}}"
                  },
                  "booking_date": {
                    "type": "string",
                    "format": "date",
                    "description": "YYYY-MM-DD",
                    "x-business-variable": "booking_date",
                    "x-template-placeholder": "{{booking_date}}"
                  },
                  "booking_time": {
                    "type": "string",
                    "pattern": "^([01]\\d|2[0-3]):[0-5]\\d$",
                    "description": "HH:mm",
                    "x-business-variable": "booking_time",
                    "x-template-placeholder": "{{booking_time}}"
                  },
                  "hold_minutes": {
                    "type": "integer",
                    "description": "Duração do hold em minutos (1–30; padrão: 10)",
                    "x-business-variable": "hold_minutes",
                    "x-template-placeholder": "{{hold_minutes}}"
                  }
                }
              },
              "example": {
                "client_id": "uuid",
                "service_id": "uuid",
                "employee_id": "uuid",
                "booking_date": "2026-10-05",
                "booking_time": "15:00",
                "hold_minutes": 10
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "id": "hold_xxx",
                  "status": "active",
                  "expires_at": "2026-10-05T18:10:00.000Z",
                  "booking_date": "2026-10-05",
                  "booking_time": "15:00"
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/booking-holds/{hold_id}": {
      "get": {
        "tags": [
          "Reservas temporárias"
        ],
        "summary": "Consultar reserva temporária",
        "description": "Consulta o estado da reserva temporária e identifica se ela ainda está ativa ou expirou.",
        "x-integration-template": "/v1/booking-holds/{{hold_id}}",
        "x-business-variables": [
          {
            "name": "hold_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador da reserva temporária",
            "businessVariable": "hold_id",
            "template": "{{hold_id}}"
          }
        ],
        "operationId": "get_booking_hold",
        "parameters": [
          {
            "name": "hold_id",
            "in": "path",
            "required": true,
            "description": "Identificador da reserva temporária",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "hold_id",
            "x-template-placeholder": "{{hold_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "id": "hold_xxx",
                  "status": "active",
                  "expires_at": "2026-10-05T18:10:00.000Z"
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/booking-holds/{hold_id}/cancel": {
      "post": {
        "tags": [
          "Reservas temporárias"
        ],
        "summary": "Cancelar reserva temporária",
        "description": "Libera o horário reservado antes do pagamento ou conclusão do checkout.",
        "x-integration-template": "/v1/booking-holds/{{hold_id}}/cancel",
        "x-business-variables": [
          {
            "name": "hold_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador da reserva temporária",
            "businessVariable": "hold_id",
            "template": "{{hold_id}}"
          }
        ],
        "operationId": "cancel_booking_hold",
        "parameters": [
          {
            "name": "hold_id",
            "in": "path",
            "required": true,
            "description": "Identificador da reserva temporária",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "hold_id",
            "x-template-placeholder": "{{hold_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "ok": true,
                  "status": "cancelled"
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/booking-holds/{hold_id}/complete": {
      "post": {
        "tags": [
          "Reservas temporárias"
        ],
        "summary": "Finalizar reserva temporária",
        "description": "Transforma o hold em agendamento real somente com pagamento confirmado no Zailom Pay e correspondente a este hold. Repetir é idempotente (already_completed).",
        "x-integration-template": "/v1/booking-holds/{{hold_id}}/complete",
        "x-business-variables": [
          {
            "name": "hold_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador da reserva temporária",
            "businessVariable": "hold_id",
            "template": "{{hold_id}}"
          },
          {
            "name": "payment_id",
            "location": "body",
            "type": "string",
            "required": true,
            "description": "ID do pagamento confirmado",
            "businessVariable": "payment_id",
            "template": "{{payment_id}}"
          }
        ],
        "operationId": "complete_booking_hold",
        "parameters": [
          {
            "name": "hold_id",
            "in": "path",
            "required": true,
            "description": "Identificador da reserva temporária",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "hold_id",
            "x-template-placeholder": "{{hold_id}}"
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "payment_id"
                ],
                "properties": {
                  "payment_id": {
                    "type": "string",
                    "description": "ID do pagamento confirmado",
                    "x-business-variable": "payment_id",
                    "x-template-placeholder": "{{payment_id}}"
                  }
                }
              },
              "example": {
                "payment_id": "pay_xxx"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "booking_id": "uuid",
                  "hold_id": "hold_xxx",
                  "payment_id": "pay_xxx",
                  "status": "confirmed"
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/bookings": {
      "post": {
        "tags": [
          "Agendamentos"
        ],
        "summary": "Criar agendamento",
        "description": "Cria agendamento direto (pagar no local, payment_status pending). Pagamento online não nasce aqui: use booking-holds -> payments -> complete. Preço/duração derivados do banco (price do corpo é ignorado). Envie booking_date + booking_time; service_id aceita combo:<id> ou use combo_id.",
        "x-integration-template": "/v1/bookings",
        "x-business-variables": [
          {
            "name": "client_id",
            "location": "body",
            "type": "uuid",
            "required": true,
            "description": "Identificador do cliente",
            "businessVariable": "client_id",
            "template": "{{client_id}}"
          },
          {
            "name": "service_id",
            "location": "body",
            "type": "string",
            "required": true,
            "description": "Serviço ou combo:<id> (ou use combo_id)",
            "businessVariable": "service_id",
            "template": "{{service_id}}"
          },
          {
            "name": "combo_id",
            "location": "body",
            "type": "uuid",
            "required": false,
            "description": "Alternativa explícita ao service_id combo:<id>",
            "businessVariable": "combo_id",
            "template": "{{combo_id}}"
          },
          {
            "name": "employee_id",
            "location": "body",
            "type": "uuid",
            "required": true,
            "description": "Identificador do profissional",
            "businessVariable": "employee_id",
            "template": "{{employee_id}}"
          },
          {
            "name": "booking_date",
            "location": "body",
            "type": "date",
            "required": true,
            "description": "YYYY-MM-DD, ex.: 2026-07-15",
            "businessVariable": "booking_date",
            "template": "{{booking_date}}"
          },
          {
            "name": "booking_time",
            "location": "body",
            "type": "time",
            "required": true,
            "description": "HH:mm, ex.: 15:00",
            "businessVariable": "booking_time",
            "template": "{{booking_time}}"
          }
        ],
        "operationId": "create_booking",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "client_id",
                  "service_id",
                  "employee_id",
                  "booking_date",
                  "booking_time"
                ],
                "properties": {
                  "client_id": {
                    "type": "string",
                    "format": "uuid",
                    "description": "Identificador do cliente",
                    "x-business-variable": "client_id",
                    "x-template-placeholder": "{{client_id}}"
                  },
                  "service_id": {
                    "type": "string",
                    "description": "Serviço ou combo:<id> (ou use combo_id)",
                    "x-business-variable": "service_id",
                    "x-template-placeholder": "{{service_id}}"
                  },
                  "combo_id": {
                    "type": "string",
                    "format": "uuid",
                    "description": "Alternativa explícita ao service_id combo:<id>",
                    "x-business-variable": "combo_id",
                    "x-template-placeholder": "{{combo_id}}"
                  },
                  "employee_id": {
                    "type": "string",
                    "format": "uuid",
                    "description": "Identificador do profissional",
                    "x-business-variable": "employee_id",
                    "x-template-placeholder": "{{employee_id}}"
                  },
                  "booking_date": {
                    "type": "string",
                    "format": "date",
                    "description": "YYYY-MM-DD, ex.: 2026-07-15",
                    "x-business-variable": "booking_date",
                    "x-template-placeholder": "{{booking_date}}"
                  },
                  "booking_time": {
                    "type": "string",
                    "pattern": "^([01]\\d|2[0-3]):[0-5]\\d$",
                    "description": "HH:mm, ex.: 15:00",
                    "x-business-variable": "booking_time",
                    "x-template-placeholder": "{{booking_time}}"
                  }
                }
              },
              "example": {
                "client_id": "uuid",
                "service_id": "uuid",
                "employee_id": "uuid",
                "booking_date": "2026-07-15",
                "booking_time": "15:00"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "id": "uuid",
                  "status": "confirmed"
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/bookings/{booking_id}": {
      "get": {
        "tags": [
          "Agendamentos"
        ],
        "summary": "Consultar agendamento",
        "description": "Retorna os detalhes do agendamento identificado por booking_id, dentro da empresa vinculada à API key.",
        "x-integration-template": "/v1/bookings/{{booking_id}}",
        "x-business-variables": [
          {
            "name": "booking_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador do agendamento",
            "businessVariable": "booking_id",
            "template": "{{booking_id}}"
          }
        ],
        "operationId": "get_booking",
        "parameters": [
          {
            "name": "booking_id",
            "in": "path",
            "required": true,
            "description": "Identificador do agendamento",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "booking_id",
            "x-template-placeholder": "{{booking_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "id": "uuid",
                  "status": "confirmed"
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/bookings/{booking_id}/cancel": {
      "post": {
        "tags": [
          "Agendamentos"
        ],
        "summary": "Cancelar agendamento",
        "description": "Cancela pelo caminho central: pago online estorna integralmente pelo Zailom Pay (refund_status/refund_message/refund_protocol na resposta; retry automático por 24h); pago no local fica devolução manual pendente. Repetir é idempotente.",
        "x-integration-template": "/v1/bookings/{{booking_id}}/cancel",
        "x-business-variables": [
          {
            "name": "booking_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador do agendamento",
            "businessVariable": "booking_id",
            "template": "{{booking_id}}"
          },
          {
            "name": "reason",
            "location": "body",
            "type": "string",
            "required": false,
            "description": "Motivo opcional",
            "businessVariable": "reason",
            "template": "{{reason}}"
          }
        ],
        "operationId": "cancel_booking",
        "parameters": [
          {
            "name": "booking_id",
            "in": "path",
            "required": true,
            "description": "Identificador do agendamento",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "booking_id",
            "x-template-placeholder": "{{booking_id}}"
          }
        ],
        "requestBody": {
          "required": false,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [],
                "properties": {
                  "reason": {
                    "type": "string",
                    "description": "Motivo opcional",
                    "x-business-variable": "reason",
                    "x-template-placeholder": "{{reason}}"
                  }
                }
              },
              "example": {
                "reason": "Cliente solicitou via WhatsApp"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "ok": true
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/bookings/{booking_id}/confirm": {
      "post": {
        "tags": [
          "Agendamentos"
        ],
        "summary": "Confirmar agendamento",
        "description": "Confirma agendamento pendente da empresa da API key (confirmado repete idempotente; cancelado/concluído retorna 409). Não confirma pagamento.",
        "x-integration-template": "/v1/bookings/{{booking_id}}/confirm",
        "x-business-variables": [
          {
            "name": "booking_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador do agendamento",
            "businessVariable": "booking_id",
            "template": "{{booking_id}}"
          }
        ],
        "operationId": "confirm_booking",
        "parameters": [
          {
            "name": "booking_id",
            "in": "path",
            "required": true,
            "description": "Identificador do agendamento",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "booking_id",
            "x-template-placeholder": "{{booking_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "data": {
                    "id": "uuid",
                    "booking_status": "confirmed"
                  }
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/bookings/{booking_id}/reschedule": {
      "post": {
        "tags": [
          "Agendamentos"
        ],
        "summary": "Reagendar",
        "description": "Reagenda data/hora (e opcionalmente profissional) com as mesmas validações de disponibilidade/duração inteira. Reagendar NÃO estorna: o pagamento continua valendo. Pago não troca de serviço/combo aqui.",
        "x-integration-template": "/v1/bookings/{{booking_id}}/reschedule",
        "x-business-variables": [
          {
            "name": "booking_id",
            "location": "path",
            "type": "uuid",
            "required": true,
            "description": "Identificador do agendamento",
            "businessVariable": "booking_id",
            "template": "{{booking_id}}"
          },
          {
            "name": "new_date",
            "location": "body",
            "type": "date",
            "required": true,
            "description": "Nova data",
            "businessVariable": "new_date",
            "template": "{{new_date}}"
          },
          {
            "name": "new_time",
            "location": "body",
            "type": "time",
            "required": true,
            "description": "Novo horário",
            "businessVariable": "new_time",
            "template": "{{new_time}}"
          },
          {
            "name": "new_employee_id",
            "location": "body",
            "type": "uuid",
            "required": false,
            "description": "Novo profissional opcional",
            "businessVariable": "new_employee_id",
            "template": "{{new_employee_id}}"
          },
          {
            "name": "new_service_id",
            "location": "body",
            "type": "string",
            "required": false,
            "description": "Troca de oferta opcional (só se não pago); aceita combo:<id>",
            "businessVariable": "new_service_id",
            "template": "{{new_service_id}}"
          },
          {
            "name": "new_combo_id",
            "location": "body",
            "type": "uuid",
            "required": false,
            "description": "Alternativa explícita para trocar para um combo",
            "businessVariable": "new_combo_id",
            "template": "{{new_combo_id}}"
          }
        ],
        "operationId": "reschedule_booking",
        "parameters": [
          {
            "name": "booking_id",
            "in": "path",
            "required": true,
            "description": "Identificador do agendamento",
            "schema": {
              "type": "string",
              "format": "uuid"
            },
            "x-business-variable": "booking_id",
            "x-template-placeholder": "{{booking_id}}"
          }
        ],
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "new_date",
                  "new_time"
                ],
                "properties": {
                  "new_date": {
                    "type": "string",
                    "format": "date",
                    "description": "Nova data",
                    "x-business-variable": "new_date",
                    "x-template-placeholder": "{{new_date}}"
                  },
                  "new_time": {
                    "type": "string",
                    "pattern": "^([01]\\d|2[0-3]):[0-5]\\d$",
                    "description": "Novo horário",
                    "x-business-variable": "new_time",
                    "x-template-placeholder": "{{new_time}}"
                  },
                  "new_employee_id": {
                    "type": "string",
                    "format": "uuid",
                    "description": "Novo profissional opcional",
                    "x-business-variable": "new_employee_id",
                    "x-template-placeholder": "{{new_employee_id}}"
                  },
                  "new_service_id": {
                    "type": "string",
                    "description": "Troca de oferta opcional (só se não pago); aceita combo:<id>",
                    "x-business-variable": "new_service_id",
                    "x-template-placeholder": "{{new_service_id}}"
                  },
                  "new_combo_id": {
                    "type": "string",
                    "format": "uuid",
                    "description": "Alternativa explícita para trocar para um combo",
                    "x-business-variable": "new_combo_id",
                    "x-template-placeholder": "{{new_combo_id}}"
                  }
                }
              },
              "example": {
                "new_date": "2026-07-11",
                "new_time": "15:00"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "ok": true
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/payments/methods": {
      "get": {
        "tags": [
          "Pagamentos"
        ],
        "summary": "Formas de pagamento",
        "description": "Retorna métodos de cobrança ONLINE pelo Zailom Pay (pix, credit_card, boleto) quando a carteira está vinculada e o método está aceito. Débito/dinheiro são pagamento no local e não aparecem.",
        "x-integration-template": "/v1/payments/methods",
        "x-business-variables": [],
        "operationId": "payment_methods",
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "payment_mode": "zailom_pay",
                  "provider": "zailom_pay",
                  "methods": [
                    "pix",
                    "credit_card"
                  ],
                  "payout_flow": null
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/payments": {
      "post": {
        "tags": [
          "Pagamentos"
        ],
        "summary": "Gerar cobrança",
        "description": "Gera cobrança online no Zailom Pay (split empresa/autônomo/taxa; saque PIX só do recebedor com KYC). Envie booking_id XOR hold_id; valor derivado do banco (amount ignorado). Pix retorna QR/copia-e-cola; crédito retorna invoice_url do checkout — nunca envie número/CVV nem cartão salvo pela API. Repetir devolve a mesma cobrança pendente.",
        "x-integration-template": "/v1/payments",
        "x-business-variables": [
          {
            "name": "booking_id",
            "location": "body",
            "type": "uuid",
            "required": false,
            "description": "ID do agendamento existente. Não envie junto com hold_id.",
            "businessVariable": "booking_id",
            "template": "{{booking_id}}"
          },
          {
            "name": "hold_id",
            "location": "body",
            "type": "uuid",
            "required": false,
            "description": "ID da reserva temporária criada por POST /booking-holds. Não envie junto com booking_id.",
            "businessVariable": "hold_id",
            "template": "{{hold_id}}"
          },
          {
            "name": "method",
            "location": "body",
            "type": "enum",
            "required": true,
            "description": "pix | credit_card | boleto (debit_card é só no local e retorna 422)",
            "businessVariable": "method",
            "template": "{{method}}"
          },
          {
            "name": "payer",
            "location": "body",
            "type": "string",
            "required": false,
            "description": "Objeto opcional {name,email,phone,cpf_cnpj}; sem ele usa o cliente do agendamento/hold",
            "businessVariable": "payer",
            "template": "{{payer}}"
          },
          {
            "name": "coupon_code",
            "location": "body",
            "type": "string",
            "required": false,
            "description": "Cupom opcional validado/reservado no servidor",
            "businessVariable": "coupon_code",
            "template": "{{coupon_code}}"
          }
        ],
        "operationId": "create_payment",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "method"
                ],
                "properties": {
                  "booking_id": {
                    "type": "string",
                    "format": "uuid",
                    "description": "ID do agendamento existente. Não envie junto com hold_id.",
                    "x-business-variable": "booking_id",
                    "x-template-placeholder": "{{booking_id}}"
                  },
                  "hold_id": {
                    "type": "string",
                    "format": "uuid",
                    "description": "ID da reserva temporária criada por POST /booking-holds. Não envie junto com booking_id.",
                    "x-business-variable": "hold_id",
                    "x-template-placeholder": "{{hold_id}}"
                  },
                  "method": {
                    "type": "string",
                    "description": "pix | credit_card | boleto (debit_card é só no local e retorna 422)",
                    "x-business-variable": "method",
                    "x-template-placeholder": "{{method}}"
                  },
                  "payer": {
                    "type": "string",
                    "description": "Objeto opcional {name,email,phone,cpf_cnpj}; sem ele usa o cliente do agendamento/hold",
                    "x-business-variable": "payer",
                    "x-template-placeholder": "{{payer}}"
                  },
                  "coupon_code": {
                    "type": "string",
                    "description": "Cupom opcional validado/reservado no servidor",
                    "x-business-variable": "coupon_code",
                    "x-template-placeholder": "{{coupon_code}}"
                  }
                }
              },
              "example": {
                "hold_id": "uuid",
                "method": "pix"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "id": "pay_xxx",
                  "method": "PIX",
                  "invoice_url": "https://example.com/i/xxx",
                  "pix_qr_code": "data:image/png;base64,...",
                  "pix_payload": "00020126...",
                  "status": "pending"
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/payments/{payment_id}": {
      "get": {
        "tags": [
          "Pagamentos"
        ],
        "summary": "Consultar pagamento",
        "description": "Consulta e reconcilia o status no Zailom Pay (webhook é o caminho principal). payment_id pode ser o ID da cobrança no Pay ou o UUID interno. Inclui refund_status quando houver estorno.",
        "x-integration-template": "/v1/payments/{{payment_id}}",
        "x-business-variables": [
          {
            "name": "payment_id",
            "location": "path",
            "type": "string",
            "required": true,
            "description": "ID do pagamento ou identificador da cobrança no Zailom Pay",
            "businessVariable": "payment_id",
            "template": "{{payment_id}}"
          }
        ],
        "operationId": "get_payment",
        "parameters": [
          {
            "name": "payment_id",
            "in": "path",
            "required": true,
            "description": "ID do pagamento ou identificador da cobrança no Zailom Pay",
            "schema": {
              "type": "string"
            },
            "x-business-variable": "payment_id",
            "x-template-placeholder": "{{payment_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "id": "pay_xxx",
                  "status": "pending",
                  "gateway_status": "PENDING",
                  "method": "PIX"
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/payments/{payment_id}/confirm": {
      "post": {
        "tags": [
          "Pagamentos"
        ],
        "summary": "Confirmar pagamento",
        "description": "Reconsulta o Zailom Pay e só confirma com prova de pagamento (nunca marca pago na mão). Se for de um hold, completa o hold e devolve booking_id.",
        "x-integration-template": "/v1/payments/{{payment_id}}/confirm",
        "x-business-variables": [
          {
            "name": "payment_id",
            "location": "path",
            "type": "string",
            "required": true,
            "description": "Identificador interno do pagamento",
            "businessVariable": "payment_id",
            "template": "{{payment_id}}"
          }
        ],
        "operationId": "confirm_payment",
        "parameters": [
          {
            "name": "payment_id",
            "in": "path",
            "required": true,
            "description": "Identificador interno do pagamento",
            "schema": {
              "type": "string"
            },
            "x-business-variable": "payment_id",
            "x-template-placeholder": "{{payment_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "data": {
                    "id": "pay_xxx",
                    "status": "confirmed"
                  }
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/payments/{payment_id}/cancel": {
      "post": {
        "tags": [
          "Pagamentos"
        ],
        "summary": "Cancelar pagamento",
        "description": "Cancela cobrança pendente e libera o hold (não apresente mais QR/link). Se já paga, estorna pelo caminho central (com booking) ou direto no Pay (hold sem booking) e devolve refund_status.",
        "x-integration-template": "/v1/payments/{{payment_id}}/cancel",
        "x-business-variables": [
          {
            "name": "payment_id",
            "location": "path",
            "type": "string",
            "required": true,
            "description": "Identificador interno do pagamento",
            "businessVariable": "payment_id",
            "template": "{{payment_id}}"
          }
        ],
        "operationId": "cancel_payment",
        "parameters": [
          {
            "name": "payment_id",
            "in": "path",
            "required": true,
            "description": "Identificador interno do pagamento",
            "schema": {
              "type": "string"
            },
            "x-business-variable": "payment_id",
            "x-template-placeholder": "{{payment_id}}"
          }
        ],
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "data": {
                    "id": "pay_xxx",
                    "status": "cancelled"
                  }
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/templates": {
      "get": {
        "tags": [
          "Notificações"
        ],
        "summary": "Listar modelos de notificação",
        "description": "Retorna os modelos de notificação configurados para a empresa vinculada à API key.",
        "x-integration-template": "/v1/templates",
        "x-business-variables": [],
        "operationId": "list_templates",
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "data": [
                    {
                      "key": "confirmation",
                      "variants": [
                        {
                          "channel": "whatsapp",
                          "configured": true,
                          "template": null
                        }
                      ]
                    }
                  ]
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    },
    "/notifications": {
      "post": {
        "tags": [
          "Notificações"
        ],
        "summary": "Disparar notificação",
        "description": "Solicita envio de notificação. Eventos `booking.*` disparam automaticamente `notify-booking-change`.",
        "x-integration-template": "/v1/notifications",
        "x-business-variables": [
          {
            "name": "event",
            "location": "body",
            "type": "string",
            "required": true,
            "description": "Ex.: booking.created",
            "businessVariable": "event",
            "template": "{{event}}"
          },
          {
            "name": "booking_id",
            "location": "body",
            "type": "uuid",
            "required": false,
            "description": "Se evento de booking",
            "businessVariable": "booking_id",
            "template": "{{booking_id}}"
          }
        ],
        "operationId": "send_notification",
        "requestBody": {
          "required": true,
          "content": {
            "application/json": {
              "schema": {
                "type": "object",
                "required": [
                  "event"
                ],
                "properties": {
                  "event": {
                    "type": "string",
                    "description": "Ex.: booking.created",
                    "x-business-variable": "event",
                    "x-template-placeholder": "{{event}}"
                  },
                  "booking_id": {
                    "type": "string",
                    "format": "uuid",
                    "description": "Se evento de booking",
                    "x-business-variable": "booking_id",
                    "x-template-placeholder": "{{booking_id}}"
                  }
                }
              },
              "example": {
                "event": "booking.created",
                "booking_id": "uuid"
              }
            }
          }
        },
        "responses": {
          "200": {
            "description": "Sucesso",
            "content": {
              "application/json": {
                "example": {
                  "ok": true
                }
              }
            }
          },
          "400": {
            "description": "Requisição inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "invalid_request",
                  "message": "Payload inválido ou parâmetros faltando."
                }
              }
            }
          },
          "401": {
            "description": "API key ausente/ inválida",
            "content": {
              "application/json": {
                "example": {
                  "error": "unauthorized"
                }
              }
            }
          },
          "403": {
            "description": "Escopo insuficiente",
            "content": {
              "application/json": {
                "example": {
                  "error": "forbidden"
                }
              }
            }
          },
          "404": {
            "description": "Recurso não encontrado",
            "content": {
              "application/json": {
                "example": {
                  "error": "not_found"
                }
              }
            }
          },
          "409": {
            "description": "Conflito (ex.: slot indisponível)",
            "content": {
              "application/json": {
                "example": {
                  "error": "slot_unavailable"
                }
              }
            }
          },
          "500": {
            "description": "Erro interno",
            "content": {
              "application/json": {
                "example": {
                  "error": "internal_error"
                }
              }
            }
          }
        },
        "security": [
          {
            "ApiKeyAuth": []
          },
          {
            "BearerAuth": []
          }
        ]
      }
    }
  }
} as const;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-api-key, content-type, apikey, accept",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

const SELF_URL = "https://api-booking.zailom.com/openapi/live";

Deno.serve((req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (req.method !== "GET") {
    return new Response(JSON.stringify({ error: "method_not_allowed" }), {
      status: 405,
      headers: { ...corsHeaders, "content-type": "application/json" },
    });
  }

  const url = new URL(req.url);
  const wantsYaml =
    url.pathname.endsWith(".yaml") ||
    url.pathname.endsWith(".yml") ||
    (req.headers.get("accept") || "").includes("yaml");

  if (wantsYaml) {
    return new Response(
      JSON.stringify({
        error: "use_json_endpoint",
        hint: "YAML disponível em booking.zailom.com/openapi.yaml (static).",
      }),
      {
        status: 406,
        headers: { ...corsHeaders, "content-type": "application/json" },
      },
    );
  }

  return new Response(JSON.stringify(spec), {
    status: 200,
    headers: {
      ...corsHeaders,
      "content-type": "application/vnd.oai.openapi+json;version=3.1",
      "cache-control": "public, max-age=300",
      "link": `<${SELF_URL}>; rel="service-desc"; type="application/vnd.oai.openapi+json"`,
      "x-openapi-version": (spec as any)?.info?.version ?? "unknown",
    },
  });
});
