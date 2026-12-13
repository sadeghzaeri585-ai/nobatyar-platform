
# Nobatyar Platform Architecture

## 1. Project Vision

Nobatyar is an AI-powered smart booking and reservation platform connecting customers, service providers, businesses, and intelligent AI agents.

## 2. Core Architecture

The platform follows a modular, API-first architecture.

Main components:

- Customer Application
- Business Owner Dashboard
- Admin Dashboard
- Backend API
- AI Orchestrator
- Agent System
- Skill Registry
- MCP Integration Layer
- Connector Integration Layer

## 3. AI Agent System

The initial AI architecture includes six specialized agents:

1. Product Agent
2. Architect Agent
3. Backend Agent
4. Frontend Agent
5. QA Agent
6. Security and DevOps Agent

The AI Orchestrator coordinates agent tasks and manages tool access.

## 4. Skill Registry

The Skill Registry manages reusable AI capabilities.

Responsibilities:

- Discover skills from GitHub repositories.
- Import compatible open-source skills.
- Validate skill structure and dependencies.
- Check licenses and security.
- Register approved skills.
- Assign skills to authorized agents.
- Track versions and updates.

## 5. MCP Integration

MCP servers provide standardized access to external tools and services.

Potential integrations:

- Maps and location services
- Payment gateways
- WhatsApp
- Instagram
- Calendar systems
- Business management tools

## 6. Connector Layer

Connectors integrate external APIs and services with Nobatyar.

All integrations must use secure credentials and controlled permissions.

## 7. Security Principles

- Never expose API keys or secrets.
- Validate third-party code before execution.
- Apply least-privilege permissions.
- Review open-source licenses.
- Require approval before installing untrusted tools.

## 8. Development Strategy

Development will proceed incrementally.

Phase 1: Repository and architecture setup.

Phase 2: Core application assessment.

Phase 3: Skill Registry development.

Phase 4: MCP and Connector integration.

Phase 5: Agent orchestration.

Phase 6: Testing and production deployment.

## 9. Current Status

Initial GitHub repository created.

Architecture documentation in progress.
